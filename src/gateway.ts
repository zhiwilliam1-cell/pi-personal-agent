import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConversationIdle } from "@earendil-works/pi-durable";
import { compactionSettings } from "./compaction.ts";
import { openAgent } from "./agent.ts";
import type { Actions } from "./tools.ts";

export interface Event {
  id: string;
  channel: string;
  thread: string;
  ts: string;
  text: string;
  reason: "direct" | "mention" | "ambient" | "patrol";
}
export type Deliver = (event: Event, kind: "send" | "react", value: string) => Promise<void>;
type Options = {
  directory: string;
  demo: boolean;
  deliver: Deliver;
  judge?: (text: string) => Promise<boolean>;
  open?: typeof openAgent;
};

// One ordered worker per data directory. Persist before acknowledging a channel event.
export function gateway(options: Options) {
  compactionSettings(); // Reject invalid settings before accepting any events.
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox(
      id TEXT PRIMARY KEY, scope TEXT, event TEXT, due INTEGER, batch TEXT, state TEXT DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS pending_events ON inbox(state,due);
    CREATE INDEX IF NOT EXISTS history ON inbox(scope,due);
    CREATE TABLE IF NOT EXISTS outbox(
      id TEXT, kind TEXT, value TEXT, state TEXT DEFAULT 'queued', PRIMARY KEY(id,kind)
    );
  `);
  function receive(event: Event, due = Date.now()) {
    const scope = createHash("sha256").update(JSON.stringify([event.channel, event.thread])).digest("hex");
    const inserted = db.prepare("INSERT OR IGNORE INTO inbox(id,scope,event,due) VALUES(?,?,?,?)")
      .run(event.id, scope, JSON.stringify(event), due).changes;
    if (inserted && event.reason === "mention" && scope === activeScope && accepting &&
        !closing && !steering && !db.prepare("SELECT 1 FROM outbox WHERE id=? AND kind='send'").get(current.id)) {
      state.run("running", event.id);
      steering = steer(event);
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
  let agent: Awaited<ReturnType<typeof openAgent>> | undefined;
  let accepting = false;
  let steering: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  // A steer joins the current run and shares its reply. Keep its own durable
  // request ID in case the process stops between admission and settlement.
  async function steer(event: Event) {
    try {
      await agent!.submit("[同一线程中有人再次 @ 你] " + event.text, event.id, true);
      state.run("done", event.id);
    } catch (error) {
      if (error instanceof ConversationIdle) {
        state.run("pending", event.id);
      } else {
        state.run("failed", event.id);
        console.error("补充消息处理失败", event.id);
      }
    }
  }

  const actions: Actions = {
    queue(kind, value) {
      if (!value.trim() || value.length > 4000) throw Error("Invalid message length");
      if (kind === "react" && (!current.ts || !/^[a-z0-9_+-]{1,64}$/.test(value))) throw Error("Invalid reaction");
      // At most one of each action per wake, even if a tool is interrupted.
      db.prepare("INSERT OR IGNORE INTO outbox(id,kind,value) VALUES(?,?,?)").run(current.id, kind, value);
    },
    history() {
      return db.prepare(`SELECT json_extract(event,'$.text') AS text, due FROM inbox
        WHERE scope=? AND due<=? ORDER BY due DESC,rowid DESC LIMIT 20`).all(activeScope, Date.now());
    },
    schedule(seconds, task) {
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 2592000 || !task.trim() || current.reason === "patrol")
        throw Error("Invalid or recursive patrol");
      receive({ ...current, id: "patrol:" + current.id, ts: "", reason: "patrol", text: "Scheduled check: " + task },
        Date.now() + seconds * 1000);
    },
  };

  async function processEvent(event: Event, scope: string, status: string) {
    if (status === "judging") {
      const wake = await options.judge?.(event.text);
      if (!wake) {
        db.prepare("UPDATE inbox SET state='silent',batch=NULL WHERE id=? AND state='judging'").run(event.id);
        return;
      }
    }
    if (status !== "ready") {
      if (scope !== activeScope) {
        await agent?.close();
        agent = undefined;
        activeScope = scope;
      }
      current = event;
      agent ??= await (options.open ?? openAgent)({
        directory: join(options.directory, scope), demo: options.demo,
      }, actions);
      // Withdrawal may have invalidated the decision while the judge or agent was opening.
      if (!db.prepare("UPDATE inbox SET state='running' WHERE id=? AND state=?").run(event.id, status).changes) return;
      accepting = event.reason !== "patrol";
      try {
        await agent.submit(event.text, event.id);
      } finally {
        accepting = false;
        await steering;
        steering = undefined;
      }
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

  async function work() {
    const next = db.prepare(`SELECT event,scope,state,batch FROM inbox AS i
      WHERE state IN ('pending','judging','running','ready') AND due<=$now
      AND (state!='pending' OR json_extract(event,'$.reason')!='ambient' OR due<=$now-20000
        OR NOT EXISTS (SELECT 1 FROM inbox AS j WHERE j.scope=i.scope AND j.state='pending'
          AND json_extract(j.event,'$.reason')='ambient' AND j.due>$now-3000))
      ORDER BY (state='pending'),due,rowid LIMIT 1`);
    for (let row; !closing && (row = next.get({ $now: Date.now() })); ) {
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
          try { await agent?.close(); } finally { db.close(); }
        }
      })();
    },
  };
}
