import type { DatabaseSync } from "node:sqlite";
import type { Event, UploadFile } from "./channel.ts";
import type { ProfileSource } from "./profile.ts";
import { workspace } from "./workspace.ts";

// The existing outbox primary key deduplicates replays per input and filename.
// SQLite stores this value as a BLOB only while a file is waiting to be sent.
export function uploads(db: DatabaseSync, profile: ProfileSource, upload: UploadFile) {
  const prior = db.prepare("SELECT 1 FROM outbox WHERE id=? AND kind=?");
  const count = db.prepare("SELECT count(*) AS n FROM outbox WHERE id=? AND kind GLOB 'file:*'");
  const insert = db.prepare("INSERT INTO outbox(id,kind,value) VALUES(?,?,?)");
  const claim = db.prepare("UPDATE outbox SET state=?,value=NULL WHERE id=? AND kind=? AND state='queued'");
  const finish = db.prepare("UPDATE outbox SET state='sent' WHERE id=? AND kind=? AND state='unknown'");
  function direct(event: Event) {
    return event.reason === "direct" && event.channel !== "local";
  }
  function queue(event: Event, name: string) {
    if (!direct(event)) throw Error("只能向当前主人私聊发送文件");
    const kind = "file:" + name;
    if (prior.get(event.id, kind)) return;
    if (Number(count.get(event.id)?.n) >= 4) throw Error("单轮最多发送四个文件");
    const settings = profile();
    const data = workspace(settings.workspace, settings.workspaceAccess).snapshot(name);
    insert.run(event.id, kind, data);
  }
  async function deliver(event: Event, kind: string, bytes: Uint8Array) {
    if (!direct(event) || profile().workspaceAccess === "off") {
      claim.run("cancelled", event.id, kind);
      console.error("文件发送权限已关闭，取消投递", event.id);
      return;
    }
    if (!claim.run("unknown", event.id, kind).changes) return;
    try {
      await upload(event, { name: kind.slice(5), bytes });
      finish.run(event.id, kind);
    } catch {
      console.error("文件发送结果未知，已停止自动重发", event.id);
    }
  }
  return { queue, deliver };
}

export function discardUploads(db: DatabaseSync, id: string) {
  db.prepare("UPDATE outbox SET state='cancelled',value=NULL WHERE id=? AND kind GLOB 'file:*' AND state='queued'").run(id);
}
