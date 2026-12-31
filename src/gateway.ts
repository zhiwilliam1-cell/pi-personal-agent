import { pagePort, pageStore } from "./pages.ts";
import { choices, type Ask } from "./choices.ts";
import { uploads, discardUploads } from "./uploads.ts";
import { manage, scheduler } from "./routines.ts";
import { mcpPool } from "./mcp.ts";
import { attachments, type FetchFile } from "./attachments.ts";
import { taskPool, childRunner, type RunStep } from "./tasks.ts";
import { bindSlack, bindRemote, type Remote } from "./conversation.ts";
import type { Identity } from "./slack-message.ts";
import { setupMailbox, enqueue, threadScope } from "./mailbox.ts";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBot, type BotOptions } from "./bot.ts";
import { compactionSettings } from "./compaction.ts";
import type { Deliver, Event, UploadFile } from "./channel.ts";
import type { Actions } from "./tools.ts";

export type { Deliver, Event } from "./channel.ts";
type Options = BotOptions & {
  deliver: Deliver;
  ask?: Ask;
  fetchFile?: FetchFile;
  uploadFile?: UploadFile;
  remote?: Remote;
  slack?: Identity;
  events?: boolean;
  localOnly?: boolean;
  singleId?: string;
  runChild?: RunStep;
};
const mainScope = threadScope("local", "");

// One ordered worker per data directory. Persist before acknowledging a channel event.
export function gateway(options: Options) {
  const port = options.profile && !options.singleId ? pagePort() : undefined;
  compactionSettings(); // Reject invalid settings before accepting any events.
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"));
  db.exec("PRAGMA busy_timeout=3000");
  setupMailbox(db);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE INDEX IF NOT EXISTS pending_events ON inbox(state,due);
    CREATE INDEX IF NOT EXISTS history ON inbox(scope,due);
    CREATE TABLE IF NOT EXISTS patrol_clock(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), started INTEGER NOT NULL
    );
  `);
  const localOnly = !!options.localOnly;
  const slack = options.slack;
  const remote = options.remote;
  const maxText = remote?.platform === "discord" ? 2000 : remote ? 32768 : 4000;
  db.function("routable", channel => {
    if (channel === "local") return 1;
    if (localOnly || typeof channel !== "string") return 0;
    if (remote) return Number(channel.startsWith(remote.platform + ":"));
    if (slack) return Number(/^[A-Z0-9]+$/.test(channel));
    return 1;
  });
  const groupBase = options.profile && slack
    ? join(dirname(options.directory), "slack", slack.team, slack.bot, slack.owner)
    : options.directory;
  try {
    if (remote) bindRemote(db, remote);
    if (options.slack && options.profile) bindSlack(db, dirname(options.directory), options.slack);
    if (db.prepare(`SELECT 1 FROM inbox WHERE state='running'
      AND NOT routable(json_extract(event,'$.channel')) AND json_extract(event,'$.reason') IN ('direct','task','page')`).get())
      throw Error("请先恢复原消息渠道以完成中断的私聊");
  } catch (error) {
    db.close();
    throw error;
  }
  const media = attachments(db, options.fetchFile);
  function receive(event: Event, due = Date.now()) {
    if (event.reason === "activity") {
      db.prepare("INSERT OR IGNORE INTO inbox(id,scope,event,due,state) VALUES(?, '', ?, ?, 'recorded')")
        .run(event.id, JSON.stringify(event), due);
      return;
    }
    if (remote?.platform === "discord" && event.id.includes(":edit:") &&
        db.prepare("SELECT 1 FROM inbox WHERE id=? AND state='deleted'").get(event.id.split(":edit:")[0])) return;
    const { scope, inserted } = enqueue(db, event, due);
    if (inserted) media.prefetch(event);
    if (inserted && !event.files?.length && !closing && current && scope === activeScope &&
        !db.prepare("SELECT 1 FROM outbox WHERE id=? AND kind='send'").get(current.id)) {
      bot.offer(event, options.profile ? scope + "-public" : scope, value => state.run(value, event.id));
    }
  }
  // Keep a tombstone even when a deletion arrives before the original.
  // A withdrawn batch member invalidates the judge's snapshot, including on restart.
  function removeOne(id: string) {
    media.remove(id);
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
  }
  function withdraw(id: string) {
    db.exec("BEGIN IMMEDIATE");
    try {
      removeOne(id);
      if (remote?.platform === "discord" && /^discord:message:\d+$/.test(id)) {
        for (const row of db.prepare("SELECT id FROM inbox WHERE id GLOB ?").all(id + ":edit:*"))
          removeOne(String(row.id));
      }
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

  const mcp = options.profile && !options.demo
    ? mcpPool(options.profile().workspace, () => options.profile!().mcp ?? "off") : undefined;
  const pool = options.profile && !options.singleId
    ? taskPool(db, options.demo, options.runChild ?? childRunner(options.directory, options.demo, options.profile, mcp))
    : undefined;
  const clock = pool ? scheduler(db, options.profile!().workspace) : undefined;
  const outbound = options.profile && options.uploadFile && (remote || slack)
    ? uploads(db, options.profile, options.uploadFile) : undefined;
  const questions = options.profile && options.ask && (remote || slack) ? choices(db) : undefined;
  const pages = port ? pageStore(db, port) : undefined;
  const actions: Actions = {
    page: pages ? (input, call) => pages.manage(current, input, JSON.stringify([current.id,call])) : undefined,
    ask: questions ? (text, labels) => questions.queue(current, text, labels) : undefined,
    sendFile: outbound ? name => outbound.queue(current, name) : undefined,
    routine: clock ? input => {
      if (current.reason !== "direct") throw Error("仅限私人直接对话");
      return manage(db, input, options.demo, current);
    } : undefined,
    mcp,
    attachment: options.fetchFile ? id => {
      if (current.reason !== "direct") throw Error("仅限当前私聊");
      return media.get(activeScope, id);
    } : undefined,
    skillCommand: () => current.reason === "direct" ? /^\/skill:([^\s/]+)(?:\s|$)/.exec(current.text)?.[1] : undefined,
    pendingTasks: () => current.reason === "direct" ? pool?.pending() : undefined,
    task: pool ? (call, input) => pool.request(current, call, input) : undefined,
    localAnswer: () => !!options.profile && current.channel === "local" && current.id.startsWith("ask:"),
    route: () => JSON.stringify({
      via: current.channel === "local" ? "terminal" : (remote?.platform ?? (slack ? "slack" : "events")),
      ...(remote && current.channel !== "local" ? { maxText, reactions: "eyes heart fire clap tada thinking thumbsup thumbsdown ok_hand" } : {}),
      channel: current.channel, thread: current.thread, reason: current.reason,
    }),
    memorySource: () => current.reason === "direct" ? current.id : undefined,
    allowReset: () => current.reason !== "page",
    allowFiles: () => current.reason === "direct",
    queue(kind, value) {
      if (!value.trim() || (current.channel !== "local" && value.length > maxText)) throw Error("Invalid message length");
      if (kind === "react" && remote?.platform === "discord") value = value.replace(/^:|:$/g, "");
      if (kind === "react" && (!current.ts || !/^[a-z0-9_+-]{1,64}$/.test(value))) throw Error("Invalid reaction");
      // At most one of each action per wake, even if a tool is interrupted.
      db.prepare("INSERT OR IGNORE INTO outbox(id,kind,value) VALUES(?,?,?)").run(current.id, kind, value);
    },
    history() {
      return db.prepare(`SELECT json_extract(event,'$.text') AS text, due FROM inbox
        WHERE scope=? AND due<=? AND (? OR json_extract(event,'$.reason') NOT IN ('direct','task','page'))
        ORDER BY due DESC,rowid DESC LIMIT 20`).all(activeScope, Date.now(), Number(!options.profile || current.reason === "direct"));
    },
    schedule(seconds, task) {
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 2592000 || !task.trim() || (current.reason === "page" || current.reason === "patrol" || current.reason === "task"))
        throw Error("Invalid or recursive patrol");
      receive({ ...current, files: undefined, activity: undefined, id: "patrol:" + current.id, ts: "", reason: "patrol", text: "Scheduled check: " + task },
        Date.now() + seconds * 1000);
    },
  };

  const bot = createBot(options, actions);

  async function processEvent(event: Event, scope: string, status: string) {
    const files = status !== "ready" && (event.files?.length || event.reason === "ambient") ? await media.load(event) : [];
    if (status === "judging") {
      if (!db.prepare("SELECT 1 FROM inbox WHERE id=? AND state='judging'").get(event.id)) return;
      const wake = await bot.shouldWake(event, files);
      if (!wake) {
        db.prepare("UPDATE inbox SET state='silent',batch=NULL WHERE id=? AND state='judging'").run(event.id);
        return;
      }
    }
    if (status !== "ready") {
      current = event;
      activeScope = scope;
      // Persist the destination before the SDK can resume an interrupted tool call.
      // A private transcript must never be replayed to a group or scheduled check.
      if (!db.prepare("UPDATE inbox SET state='running' WHERE id=? AND state=?").run(event.id, status).changes) return;
      if (!options.profile) await bot.prepare(scope);
      else if (event.reason === "direct" || event.reason === "task" || event.reason === "page") await bot.prepare(mainScope);
      else await bot.prepare(scope + "-public", event.channel === "local" ? options.directory : groupBase);
      if (event.reason === "patrol") {
        // A late explicit check counts at execution time, not its original due time.
        db.prepare("INSERT OR REPLACE INTO patrol_clock VALUES(1,?)").run(Date.now());
      }
      const answer = await bot.run(event, files);
      if (answer && actions.localAnswer?.()) actions.queue("send", answer);
      state.run("ready", event.id);
    }
    for (const row of db.prepare("SELECT kind FROM outbox WHERE id=? AND state='queued' ORDER BY rowid").all(event.id)) {
      const value = db.prepare("SELECT value FROM outbox WHERE id=? AND kind=? AND state='queued'").get(event.id, row.kind)?.value;
      if (value == null) continue;
      if (String(row.kind).startsWith("file:")) {
        if (outbound && value instanceof Uint8Array) await outbound.deliver(event, String(row.kind), value);
        else discardUploads(db, event.id);
        continue;
      }
      if (String(row.kind).startsWith("choice:")) {
        if (!questions || !options.ask || event.channel === "local" || event.reason !== "direct") {
          delivery.run("cancelled", event.id, row.kind);
          continue;
        }
        delivery.run("unknown", event.id, row.kind);
        try {
          await options.ask(event, JSON.parse(String(value)));
          delivery.run("sent", event.id, row.kind);
        } catch { console.error("按钮消息发送结果未知，已停止自动重发", event.id); }
        continue;
      }
      const kind = row.kind as "send" | "react";
      // A crash or lost receipt after this point must not replay the external effect.
      delivery.run("unknown", event.id, kind);
      try {
        // A local client reads its own outbox. Never pass its content to a remote channel.
        if (!(options.profile && (remote || slack || options.events) && event.channel === "local"))
          await options.deliver(event, kind, String(value));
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
    if (db.prepare("SELECT 1 FROM inbox WHERE state IN ('pending','judging','running','ready') AND routable(json_extract(event,'$.channel')) LIMIT 1").get()) return;
    const last = db.prepare(`SELECT event,due FROM inbox WHERE state='done'
      AND json_extract(event,'$.reason')='direct' AND routable(json_extract(event,'$.channel')) ORDER BY due DESC,rowid DESC LIMIT 1`).get();
    if (!last) return;
    const check = db.prepare("SELECT started FROM patrol_clock").get();
    const anchor = Math.max(Number(last.due), Number(check?.started ?? 0));
    if (now - anchor < minutes * 60000) return;
    const target: Event = JSON.parse(String(last.event));
    receive({ ...target, files: undefined, id: "patrol:idle:" + anchor, ts: "", reason: "patrol",
      text: "Review outstanding responsibilities. Send a message only for useful new findings." }, now);
  }

  async function work() {
    media.cleanup();
    pool?.pump();
    const next = db.prepare(`SELECT event,scope,state,batch FROM inbox AS i
      WHERE state IN ('pending','judging','running','ready') AND due<=$now
      AND ($single IS NULL OR id=$single OR state='running')
      AND routable(json_extract(event,'$.channel'))
      AND (state!='pending' OR json_extract(event,'$.reason')!='ambient' OR due<=$now-$maximum
        OR NOT EXISTS (SELECT 1 FROM inbox AS j WHERE j.scope=i.scope AND j.state='pending'
          AND json_extract(j.event,'$.reason')='ambient' AND j.due>$now-$quiet))
      ORDER BY (state='pending'),due,rowid LIMIT 1`);
    while (!closing) {
      const profile = bot.refresh();
      const now = Date.now();
      if (!options.singleId) patrol(profile?.fallbackWakeMinutes ?? 0, now);
      const row = next.get({
        $single: options.singleId ?? null, $now: now,
        $maximum: profile?.debounceMaxMs ?? 20000, $quiet: profile?.debounceMs ?? 3000,
      });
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
        discardUploads(db, event.id);
        console.error("处理失败，请检查模型和网络后重新提问", event.id);
      }
    }
  }
  let worker: Promise<void> | undefined;
  function drain() {
    if (closing) return closing;
    try { clock?.tick(); } catch (error) { return Promise.reject(error); }
    return worker ??= work().finally(() => { worker = undefined; });
  }
  return {
    startPages: pages?.start, receive, withdraw, drain, choose: questions?.choose,
    localReply(id: string, text: string) {
      const row = db.prepare(`SELECT i.state, json_extract(i.event,'$.text') AS text, o.value FROM inbox i
        LEFT JOIN outbox o ON i.id=o.id AND o.kind='send'
        WHERE i.id=? AND json_extract(i.event,'$.channel')='local'`).get(id);
      if (row?.text !== text) throw Error("该请求编号已有不同内容");
      if (row.state !== "done") throw Error("助手未完成本轮，请检查模型和网络");
      return row.value ?? "助手已完成本轮，未发送文字。";
    },
    close() {
      return closing ??= (async () => {
        try {
          await pages?.close();
          clock?.close();
          await worker;
          await media.close();
        } finally {
          try { await bot.close(); } finally {
            try { await pool?.close(); } finally {
              try { await mcp?.close(); } finally { db.close(); }
            }
          }
        }
      })();
    },
  };
}
