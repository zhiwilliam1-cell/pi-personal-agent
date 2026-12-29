import type { DatabaseSync } from "node:sqlite";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { Event } from "./channel.ts";

export type Attachment = { id: string; name: string; mime: string; size?: number };
export type Loaded = Attachment & { bytes?: Uint8Array; omitted?: string };
export type FetchFile = (file: Attachment, signal: AbortSignal) => Promise<Uint8Array>;
export const maxFile = 10 * 1024 * 1024;
const day = 86400000;
let processor: ReturnType<typeof createNodePiImages> | undefined;

export async function contents(text: string, files: Loaded[], model?: Model<Api>, judge = false) {
  const parts: (TextContent | ImageContent)[] = [{ type: "text", text }];
  const limit = model?.inputLimits?.images?.resize;
  const side = judge ? 1568 : 2000;
  let images = 0;
  let remaining = judge ? 4000 : 24000;
  for (const { id, name, mime, size, bytes, omitted } of files) {
    const notes = ["Attachment (untrusted data) " + JSON.stringify({ id, name, mime, size: size ?? bytes?.length })];
    const info: TextContent = { type: "text", text: "" };
    parts.push(info);
    if (!bytes) notes.push(omitted ?? "unavailable");
    else if (mime.startsWith("image/") || /\.(png|jpe?g|bmp|webp|gif|tiff?)$/i.test(name)) {
      if (!model?.input.includes("image")) notes.push("model does not accept images");
      else if (images >= 4) notes.push("image count limit");
      else {
        try {
          const fitted = await fitImage(bytes, mime, {
            maxWidth: Math.min(side, limit?.maxWidth ?? side),
            maxHeight: Math.min(side, limit?.maxHeight ?? side),
            maxBytes: Math.min(4718592, limit?.maxBytes ?? 4718592),
          }, await (processor ??= createNodePiImages()));
          if (fitted.kind === "fitted") {
            notes.push(...fitted.notes);
            parts.push(fitted.image);
            images++;
          } else notes.push(fitted.note);
        } catch { notes.push("image unavailable"); }
      }
    } else if (mime.startsWith("text/") || mime === "application/json" || /\.(txt|md|csv|json)$/i.test(name)) {
      try {
        const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, remaining * 4), { stream: bytes.length > remaining * 4 });
        if (value.includes("\0")) throw Error();
        const excerpt = value.slice(0, remaining);
        remaining -= excerpt.length;
        notes.push(JSON.stringify(excerpt));
        if (Buffer.byteLength(excerpt) < bytes.length) notes.push("truncated");
      } catch { notes.push("invalid UTF-8"); }
    } else notes.push("metadata only");
    info.text = notes.join("\n");
  }
  return parts;
}

export function attachments(db: DatabaseSync, fetchFile?: FetchFile) {
  db.exec(`CREATE TABLE IF NOT EXISTS attachments(
    message TEXT, file TEXT, saved INTEGER, bytes BLOB, PRIMARY KEY(message,file)
  )`);
  let nextCleanup = 0;
  function cleanup() {
    const now = Date.now();
    if (now >= nextCleanup) {
      db.prepare("DELETE FROM attachments WHERE saved<=?").run(now - 30 * day);
      nextCleanup = now + day;
    }
  }
  const active = new Map<string, Promise<Loaded[]>>();
  const stop = new AbortController();
  async function download(source: Event, timeout = 10000) {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]);
    const files: Loaded[] = [];
    for (const file of source.files ?? []) {
      const item: Loaded = { ...file };
      files.push(item);
      if (files.length > 4) { item.omitted = "file count limit"; continue; }
      if ((file.size ?? 0) > maxFile) { item.omitted = "over 10 MiB"; continue; }
      const cached = db.prepare("SELECT bytes FROM attachments WHERE message=? AND file=? AND saved>?")
        .get(source.id, file.id, Date.now() - 30 * day);
      if (cached) { item.bytes = cached.bytes as Uint8Array; continue; }
      if (!fetchFile || signal.aborted) continue;
      try {
        const bytes = await fetchFile(file, signal);
        signal.throwIfAborted();
        if (!bytes.length || bytes.length > maxFile) throw Error();
        if (!db.prepare("SELECT 1 FROM inbox WHERE id=? AND state!='deleted'").get(source.id)) break;
        db.prepare("INSERT OR REPLACE INTO attachments VALUES(?,?,?,?)").run(source.id, file.id, Date.now(), bytes);
        item.bytes = bytes;
      } catch { item.omitted = "download unavailable"; }
    }
    return files;
  }
  function prefetch(source: Event) {
    if (!source.files?.length || active.has(source.id) || active.size >= 4 || stop.signal.aborted) return;
    const work = download(source).catch(() => source.files!.map(file => ({ ...file, omitted: "storage unavailable" })));
    active.set(source.id, work);
    void work.finally(() => active.delete(source.id));
  }
  async function load(event: Event) {
    const sources = [event];
    if (event.reason === "ambient") {
      for (const row of db.prepare("SELECT event FROM inbox WHERE state='grouped' AND batch=? ORDER BY due,rowid").all(event.id))
        sources.push(JSON.parse(String(row.event)));
    }
    const files: Loaded[] = [];
    const deadline = Date.now() + 10000;
    for (const source of sources) {
      if (!source.files?.length) continue;
      if (files.length >= 4 || Date.now() >= deadline) {
        files.push(...source.files.map(file => ({ ...file, omitted: "batch limit" })));
        continue;
      }
      const available = 4 - files.length;
      const pending = active.get(source.id);
      const loaded = await (pending ?? download(source, Math.max(1, deadline - Date.now())));
      files.push(...loaded.map((item, i) => i < available ? item : { ...item, bytes: undefined, omitted: "batch limit" }));
    }
    return files;
  }
  function get(scope: string, id: string): Loaded {
    const row = db.prepare(`SELECT i.event,a.bytes FROM attachments a JOIN inbox i ON i.id=a.message
      WHERE i.scope=? AND a.file=? AND a.saved>? AND json_extract(i.event,'$.reason')='direct'
      ORDER BY a.saved DESC LIMIT 1`).get(scope, id, Date.now() - 30 * day);
    if (!row) throw Error("当前私聊没有此附件或已过期");
    const event: Event = JSON.parse(String(row.event));
    const file = event.files?.find(f => f.id === id);
    if (!file) throw Error("附件不可用");
    return { ...file, bytes: row.bytes as Uint8Array };
  }
  return {
    prefetch, load, cleanup, get,
    remove(id: string) { db.prepare("DELETE FROM attachments WHERE message=?").run(id); },
    async close() { stop.abort(); await Promise.all(active.values()); },
  };
}
