import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Event } from "./channel.ts";

export function threadScope(channel: string, thread: string) {
  return createHash("sha256").update(JSON.stringify([channel, thread])).digest("hex");
}

export function enqueue(db: DatabaseSync, event: Event, due: number) {
  const scope = threadScope(event.channel, event.thread);
  const inserted = db.prepare("INSERT OR IGNORE INTO inbox(id,scope,event,due) VALUES(?,?,?,?)")
    .run(event.id, scope, JSON.stringify(event), due).changes;
  return { scope, inserted };
}

export function setupMailbox(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox(
      id TEXT PRIMARY KEY, scope TEXT, event TEXT, due INTEGER, batch TEXT, state TEXT DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS outbox(
      id TEXT, kind TEXT, value TEXT, state TEXT DEFAULT 'queued', PRIMARY KEY(id,kind)
    );
  `);
}
