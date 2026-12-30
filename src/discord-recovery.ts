import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Inbox } from "./channel.ts";
import type { Remote } from "./conversation.ts";
import { fromDiscord, snowflake, type DiscordMessage, type Rest } from "./discord-message.ts";

export type Place = { id: string; type: number; thread_metadata?: { archive_timestamp: string } };
const lowerBound = (ms: number) => String(BigInt(ms - 1420070400000) << 22n);
const textTypes = [0, 5];
const threadTypes = [10, 11, 12];
const archiveTypes = [0, 5, 15, 16];

// Only a completed scan advances the cursor. A live socket event can add a
// place, but never moves the scan past an unfinished page.
export function discordRecovery(directory: string, account: Remote, inbox: Inbox, rest: Rest, now = Date.now) {
  const db = new DatabaseSync(join(directory, "discord-cursors.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS places(id TEXT PRIMARY KEY, type INTEGER, since INTEGER)");
  const add = db.prepare("INSERT OR IGNORE INTO places VALUES(?,?,?)");
  const advance = db.prepare("UPDATE places SET since=? WHERE id=?");
  add.run("", -1, now());
  const start = Number(db.prepare("SELECT since FROM places WHERE id=''").get()!.since);
  const stop = new AbortController();
  function remember(place: Place) {
    if (snowflake(place.id) && [...archiveTypes, ...threadTypes, 1].includes(place.type))
      add.run(place.id, place.type, start);
  }
  async function archived(id: string, since: number) {
    let before = "";
    for (;;) {
      stop.signal.throwIfAborted();
      const page = await rest("GET", `/channels/${id}/threads/archived/public?limit=100${before ? "&before=" + encodeURIComponent(before) : ""}`) as {
        threads: Place[]; has_more: boolean;
      };
      for (const thread of page.threads) {
        if (Date.parse(thread.thread_metadata?.archive_timestamp ?? "") >= since) remember(thread);
      }
      if (!page.has_more) return;
      const last = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
      if (!last || !Number.isFinite(Date.parse(last)) || (before && Date.parse(last) >= Date.parse(before)))
        throw Error("归档线程分页未推进");
      if (Date.parse(last) < since) return;
      before = last;
    }
  }
  async function history(id: string, dm: boolean, since: number, end: number) {
    const low = BigInt(lowerBound(since));
    let before = lowerBound(end);
    const events = [];
    while (BigInt(before) > low) {
      stop.signal.throwIfAborted();
      const messages = await rest("GET", `/channels/${id}/messages?limit=100&before=${before}`) as DiscordMessage[];
      if (!Array.isArray(messages)) throw Error("历史响应格式无效");
      let oldest = BigInt(before);
      for (const m of messages) {
        if (!snowflake(m.id) || m.channel_id !== id) throw Error("消息位置无效");
        const stamp = BigInt(m.id);
        if (stamp < oldest) oldest = stamp;
        if (stamp < low || stamp >= BigInt(before)) continue;
        const event = fromDiscord(m, account, dm);
        if (event) events.push(event);
      }
      if (messages.length < 100 || oldest <= low) break;
      if (oldest >= BigInt(before)) throw Error("历史分页未推进");
      before = String(oldest);
    }
    events.sort((a, b) => BigInt(a.ts) < BigInt(b.ts) ? -1 : 1);
    for (const event of events) inbox.receive(event);
  }
  async function scan() {
    const end = now();
    const seen = new Set<string>();
    // Discovery can add archived threads while the scan is running.
    for (;;) {
      const places = db.prepare("SELECT * FROM places WHERE id!=''").all().filter(p => !seen.has(String(p.id)));
      if (!places.length || stop.signal.aborted) break;
      for (const row of places) {
        if (stop.signal.aborted) return;
        const id = String(row.id), type = Number(row.type), since = Number(row.since);
        seen.add(id);
        let complete = true;
        if (archiveTypes.includes(type)) {
          try { await archived(id, since); } catch { complete = false; }
        }
        if (type === 1 || textTypes.includes(type) || threadTypes.includes(type)) {
          try { await history(id, type === 1, since, end); } catch { complete = false; }
        }
        if (complete) advance.run(Math.max(since, end - 60000), id);
        else if (!stop.signal.aborted) console.error("Discord 补收未完成，已保留进度", id);
      }
    }
  }
  let active: Promise<void> | undefined;
  let queued = false;
  function recover() {
    if (stop.signal.aborted) return Promise.resolve();
    if (active) { queued = true; return active; }
    active = (async () => {
      do { queued = false; await scan(); } while (queued && !stop.signal.aborted);
    })().finally(() => { active = undefined; });
    return active;
  }
  return {
    remember, recover,
    async close() { stop.abort(); try { await active; } finally { db.close(); } },
  };
}
