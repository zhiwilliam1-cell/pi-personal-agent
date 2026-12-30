import { gateway } from "./gateway.ts";
import { randomUUID } from "node:crypto";
import { mailbox as data } from "./conversation.ts";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { inspectBot } from "./control.ts";
import { enqueue } from "./mailbox.ts";
import type { ProfileSource } from "./profile.ts";
import { runChannel } from "./runtime.ts";

export async function single(directory: string, demo: boolean, profile: ProfileSource, requestId: string, text: string) {
  const id = "ask:" + requestId;
  const app = gateway({ directory: data(directory, demo), demo, profile, localOnly: true, singleId: id, deliver: async () => {} });
  try {
    app.receive({ id, channel: "local", thread: "", ts: id, reason: "direct", text });
    await app.drain();
    return app.localReply(id, text);
  } finally { await app.close(); }
}

export function serve(directory: string, demo: boolean, profile: ProfileSource, signal: AbortSignal, ready: () => void) {
  return runChannel({
    // The outbox itself is the local delivery destination. No remote side effect.
    async deliver() {},
    async listen() {
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  }, { directory: data(directory, demo), profile, demo, ready, pollMs: 250 });
}

export function replies(directory: string, demo: boolean) {
  const db = new DatabaseSync(join(data(directory, demo), "gateway.sqlite"), { readOnly: true });
  try {
    return db.prepare(`SELECT o.id,o.kind,o.value FROM outbox o JOIN inbox i ON o.id=i.id
      WHERE json_extract(i.event,'$.channel')='local' AND i.state='done' AND o.state IN ('sent','unknown') ORDER BY o.rowid DESC LIMIT 20`).all().reverse();
  } finally { db.close(); }
}

export async function chat(directory: string, demo: boolean, message: string, requestId?: string) {
  const mode = demo ? "serve-demo" : "serve";
  function check() {
    const status = inspectBot(directory);
    if (status.state !== "running" || (status.mode !== mode && !(["slack", "telegram", "discord"].includes(status.mode) && !demo))) {
      throw Error("请先用同一助手启动 --serve" + (demo ? " --demo" : "、--slack、--telegram 或 --discord"));
    }
  }
  check();
  const db = new DatabaseSync(join(data(directory, demo), "gateway.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const query = db.prepare(`SELECT state,json_extract(event,'$.text') AS text FROM inbox WHERE id=?`);
    const answer = db.prepare(`SELECT value FROM outbox WHERE id=? AND kind='send' AND state IN ('sent','unknown')`);
    async function send(text: string) {
      check();
      const id = "chat:" + (requestId ?? randomUUID());
      enqueue(db, { id, channel: "local", thread: "", ts: id, text, reason: "direct" }, Date.now());
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        const row = query.get(id);
        if (row?.text !== text) throw Error("该请求编号已有不同内容");
        if (row.state === "failed") throw Error("助手未完成本轮，请检查模型后用新编号重试");
        if (row.state === "done") {
          console.log(answer.get(id)?.value ?? "助手已完成本轮，未发送文字。");
          return;
        }
        await sleep(100);
        check();
      }
      throw Error("等待超时，消息已入队，可用 --replies 查看结果");
    }
    if (message) return await send(message);
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (line.trim() === "/exit") break;
        if (line.trim()) await send(line.trim());
      }
    } finally { lines.close(); }
  } finally { db.close(); }
}
