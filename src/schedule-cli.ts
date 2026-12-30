import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { mailbox } from "./conversation.ts";
import { setupMailbox, enqueue } from "./mailbox.ts";
import { setup, manage, duration } from "./routines.ts";

const string = { type: "string" } as const;
function wake(db: DatabaseSync, args: string[]) {
  if (args.length === 1 && args[0] === "--list")
    return db.prepare(`SELECT id,due,json_extract(event,'$.text') AS text FROM inbox
      WHERE state='pending' AND (id LIKE 'wake:%' OR id LIKE 'patrol:%') ORDER BY due`).all();
  if (args.length === 2 && args[0] === "--cancel") {
    const id = args[1];
    return { cancelled: db.prepare(`UPDATE inbox SET state='cancelled' WHERE state='pending' AND id=?
      AND (id LIKE 'wake:%' OR id LIKE 'patrol:%')`).run(id.includes(":") ? id : "wake:manual:" + id).changes };
  }
  const { values: v } = parseArgs({ args, options: { in: string, at: string, note: string, from: string, id: string } });
  if ((v.in === undefined) === (v.at === undefined) || !v.note?.trim() || v.note.length > 15000 ||
      !/^[\w-]{1,100}$/.test(v.id ?? "auto") || !/^[\w-]{1,64}$/.test(v.from ?? "local")) throw Error("提醒参数无效");
  const due = v.in === undefined ? Date.parse(v.at!) : Date.now() + duration(v.in);
  if (!Number.isFinite(due)) throw Error("时间无效");
  const id = "wake:manual:" + (v.id ?? randomUUID());
  const { inserted } = enqueue(db, { id, channel: "local", thread: "", ts: "", reason: "patrol",
    text: "Scheduled check (" + (v.from ?? process.env.PI_FROM ?? "local") + "): " + v.note }, due);
  return { id, inserted, due: db.prepare("SELECT due FROM inbox WHERE id=?").get(id)?.due };
}

export function scheduleCommand(base: string, demo: boolean, mode: string, args: string[]) {
  const directory = mailbox(base, demo);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=3000");
    setupMailbox(db);
    if (mode === "--wake") return wake(db, args);
    setup(db);
    const [action, name, ...flags] = args;
    if (action === "look" && args.length === 1)
      return manage(db, { action: "add", name: "look", cron: "0 8-22/3 * * *",
        child: "Check for time-sensitive items in accessible workspace notes. Report only actionable findings." }, demo);
    if (action === "list" && args.length === 1 || action === "remove" && args.length === 2)
      return manage(db, { action, name }, demo);
    if (action !== "add") throw Error("请使用 add、list、remove 或 look");
    const { values } = parseArgs({ args: flags, options: { every: string, cron: string, run: string, child: string,
      note: string, model: string, thinking: string, timeout: string } });
    return manage(db, { action, name, ...values }, demo);
  } finally { db.close(); }
}
