import { enqueue } from "./mailbox.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBot, type BotOptions } from "./bot.ts";
import { compactionSettings } from "./compaction.ts";
import type { Deliver, Event } from "./channel.ts";
import type { Actions } from "./tools.ts";

export type { Deliver, Event } from "./channel.ts";
type Options = BotOptions & { deliver: Deliver };

// One ordered worker per data directory. Persist before acknowledging a channel event.
export function gateway(options: Options) {
  compactionSettings(); // Reject invalid settings before accepting any events.
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"));
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS inbox(
      id TEXT PRIMARY KEY, scope TEXT, event TEXT, due INTEGER, batch TEXT, state TEXT DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS pending_events ON inbox(state,due);
    CREATE INDEX IF NOT EXISTS history ON inbox(scope,due);
    CREATE TABLE IF NOT EXISTS patrol_clock(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), started INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox(
      id TEXT, kind TEXT, value TEXT, state TEXT DEFAULT 'queued', PRIMARY KEY(id,kind)
    );
  `);
  function receive(event: Event, due = Date.now()) {
    if (event.reason === "activity") {
      db.prepare("INSERT OR IGNORE INTO inbox(id,scope,event,due,state) VALUES(?, '', ?, ?, 'recorded')")
        .run(event.id, JSON.stringify(event), due);
      return;
    }
    const { scope, inserted } = enqueue(db, event, due);
    if (inserted && !closing && current && scope === activeScope &&
        !db.prepare("SELECT 1 FROM outbox WHERE id=? AND kind='send'").get(current.id)) {
      bot.offer(event, options.profile ? scope + "-public" : scope, value => state.run(value, event.id));
    }
  }
  // Keep a tombstone even when Slack delivers deletion before the original.
  // A withdrawn batch member invalidates the judge's snapshot, including on restart.
  function withdraw(id: string) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT state,batch FROM inbox WHERE id=?").get(id);
      const leader = row?.state === "grouped" ? row.batch : id;
      if (leader) {
        const changed = db.prepare("UPDATE inbox SET state='pending',batch=NULL WHERE id=? AND state='judging'")
          .run(leader).changes;
        if (changed) db.prepare("UPDATE inbox SET state='pending',batch=NULL WHERE state='grouped' AND batch=?")
          .run(leader);
      }
      db.prepare(`INSERT INTO inbox(id,scope,event,due,state) VALUES(?, '', '{}', 0, 'deleted')
        ON CONFLICT(id) DO UPDATE SET state='deleted',event='{}',batch=NULL
        WHERE state IN ('pending','grouped','silent','failed')`).run(id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  // Freeze each group before the asynchronous judge runs. Later arrivals start a new batch.
  function batch(event: Event, scope: string) {
    const rows = db.prepare(`SELECT id,event FROM inbox WHERE state='pending'
      AND scope=? AND json_extract(event,'$.reason')='ambient' ORDER BY due,rowid`).all(scope);
    const messages = rows.map(row => JSON.parse(String(row.event)).text).join("\n");
    db.exec("BEGIN IMMEDIATE");
    try {
      const group = db.prepare("UPDATE inbox SET state='grouped',batch=? WHERE id=?");
      for (const row of rows.slice(1)) group.run(event.id, row.id);
      db.prepare("UPDATE inbox SET state='judging',batch=? WHERE id=?").run(messages, event.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    event.text = messages;
  }
  const state = db.prepare("UPDATE inbox SET state=? WHERE id=?");
  const delivery = db.prepare("UPDATE outbox SET state=? WHERE id=? AND kind=?");
  let current: Event;
  let activeScope = "";
  let closing: Promise<void> | undefined;

  const actions: Actions = {
    memorySource: () => current.reason === "direct" ? current.id : undefined,
    allowFiles: () => current.reason === "direct",
    queue(kind, value) {
      if (!value.trim() || value.length > 4000) throw Error("Invalid message length");
      if (kind === "react" && (!current.ts || !/^[a-z0-9_+-]{1,64}$/.test(value))) throw Error("Invalid reaction");
      // At most one of each action per wake, even if a tool is interrupted.
      db.prepare("INSERT OR IGNORE INTO outbox(id,kind,value) VALUES(?,?,?)").run(current.id, kind, value);
    },
    history() {
      return db.prepare(`SELECT json_extract(event,'$.text') AS text, due FROM inbox
        WHERE scope=? AND due<=? AND (? OR json_extract(event,'$.reason') != 'direct')
        ORDER BY due DESC,rowid DESC LIMIT 20`).all(activeScope, Date.now(), Number(!options.profile || current.reason === "direct"));
    },
    schedule(seconds, task) {
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 2592000 || !task.trim() || current.reason === "patrol")
        throw Error("Invalid or recursive patrol");
      receive({ ...current, activity: undefined, id: "patrol:" + current.id, ts: "", reason: "patrol", text: "Scheduled check: " + task },
        Date.now() + seconds * 1000);
    },
  };

  const bot = createBot(options, actions);

  async function processEvent(event: Event, scope: string, status: string) {
    if (status === "judging") {
      const wake = await bot.shouldWake(event);
      if (!wake) {
        db.prepare("UPDATE inbox SET state='silent',batch=NULL WHERE id=? AND state='judging'").run(event.id);
        return;
      }
    }
    if (status !== "ready") {
      current = event;
      activeScope = scope;
      // SDK transcripts retain earlier system sections. Never replay a private
      // transcript for a different audience, even with identical channel IDs.
      await bot.prepare(options.profile && event.reason !== "direct" ? scope + "-public" : scope);
      // Withdrawal may have invalidated the decision while the judge or agent was opening.
      if (!db.prepare("UPDATE inbox SET state='running' WHERE id=? AND state=?").run(event.id, status).changes) return;
      if (event.reason === "patrol") {
        // A late explicit check counts at execution time, not its original due time.
        db.prepare("INSERT OR REPLACE INTO patrol_clock VALUES(1,?)").run(Date.now());
      }
      await bot.run(event);
      state.run("ready", event.id);
    }
    for (const row of db.prepare("SELECT kind,value FROM outbox WHERE id=? AND state='queued'").all(event.id)) {
      const kind = row.kind as "send" | "react";
      // A crash or lost receipt after this point must not replay the external effect.
      delivery.run("unknown", event.id, kind);
      try {
        await options.deliver(event, kind, String(row.value));
        delivery.run("sent", event.id, kind);
      } catch {
        console.error("发送结果未知，已停止自动重发", event.id, kind);
      }
    }
    state.run("done", event.id);
  }

  // Only use a direct conversation as a fallback destination. An explicit
  // scheduled check takes precedence, including while the process is offline.
  function patrol(minutes: number, now: number) {
    if (!minutes) return;
    if (db.prepare("SELECT 1 FROM inbox WHERE state IN ('pending','judging','running','ready') LIMIT 1").get()) return;
    const last = db.prepare(`SELECT event,due FROM inbox WHERE state='done'
      AND json_extract(event,'$.reason')='direct' ORDER BY due DESC,rowid DESC LIMIT 1`).get();
    if (!last) return;
    const check = db.prepare("SELECT started FROM patrol_clock").get();
    const anchor = Math.max(Number(last.due), Number(check?.started ?? 0));
    if (now - anchor < minutes * 60000) return;
    const target: Event = JSON.parse(String(last.event));
    receive({ ...target, id: "patrol:idle:" + anchor, ts: "", reason: "patrol",
      text: "Review outstanding responsibilities. Send a message only for useful new findings." }, now);
  }

  async function work() {
    const next = db.prepare(`SELECT event,scope,state,batch FROM inbox AS i
      WHERE state IN ('pending','judging','running','ready') AND due<=$now
      AND (state!='pending' OR json_extract(event,'$.reason')!='ambient' OR due<=$now-$maximum
        OR NOT EXISTS (SELECT 1 FROM inbox AS j WHERE j.scope=i.scope AND j.state='pending'
          AND json_extract(j.event,'$.reason')='ambient' AND j.due>$now-$quiet))
      ORDER BY (state='pending'),due,rowid LIMIT 1`);
    while (!closing) {
      const profile = bot.refresh();
      const now = Date.now();
      patrol(profile?.fallbackWakeMinutes ?? 0, now);
      const row = next.get({ $now: now, $maximum: profile?.debounceMaxMs ?? 20000, $quiet: profile?.debounceMs ?? 3000 });
      if (!row) break;
      const event: Event = JSON.parse(String(row.event));
      if (row.batch) event.text = String(row.batch);
      let status = String(row.state);
      try {
        if (status === "pending" && event.reason === "ambient") {
          batch(event, String(row.scope));
          status = "judging";
        }
        await processEvent(event, String(row.scope), status);
      } catch {
        // Leave a cancelled snapshot alone, even when its judge rejected.
        const failed = db.prepare(`UPDATE inbox SET state='failed' WHERE id=? AND state!='deleted'
          AND NOT (state='pending' AND ?='judging')`).run(event.id, status);
        if (!failed.changes) continue;
        console.error("处理失败，请检查模型和网络后重新提问", event.id);
      }
    }
  }
  let worker: Promise<void> | undefined;
  function drain() {
    if (closing) return closing;
    return worker ??= work().finally(() => { worker = undefined; });
  }
  return {
    receive, withdraw, drain,
    close() {
      return closing ??= (async () => {
        try {
          await worker;
        } finally {
          try { await bot.close(); } finally { db.close(); }
        }
      })();
    },
  };
}
