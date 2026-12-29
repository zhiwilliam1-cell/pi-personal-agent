import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Event, Inbox } from "./channel.ts";
import { fromSlack, type Identity } from "./slack-message.ts";

type Page = { response_metadata?: { next_cursor?: string }; has_more?: boolean };
type HistoryMessage = {
  ts?: string; user?: string; bot_id?: string; subtype?: string; thread_ts?: string;
  files?: import("./slack-files.ts").SlackFile[];
  text?: string; reply_count?: number;
};
type Source = {
  channels(type: string, cursor?: string): Promise<Page & { channels?: { id?: string }[] }>;
  messages(query: {
    channel: string; thread: string; oldest: string; latest: string;
    inclusive: boolean; limit: number; cursor?: string;
  }): Promise<Page & { messages?: HistoryMessage[] }>;
};

async function limited<T>(signal: AbortSignal, load: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await load();
    } catch (error) {
      const failure = error as { code?: string; retryAfter?: number };
      if (failure?.code !== "slack_webapi_rate_limited_error" || attempt >= 3) throw error;
      const seconds = Math.max(1, failure.retryAfter || 1);
      await sleep(seconds * 1000, undefined, { signal });
    }
  }
}

async function* pages<T extends Page>(signal: AbortSignal, load: (cursor?: string) => Promise<T>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await limited(signal, () => load(cursor));
    yield page;
    cursor = page.response_metadata?.next_cursor?.trim();
    if ((!cursor && page.has_more) || (cursor && seen.has(cursor))) throw Error("分页不完整");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

// Store positions separately from the live inbox. A new live event cannot advance
// a checkpoint across a gap or a partially fetched page.
export function slackRecovery(directory: string, identity: Identity, inbox: Inbox, source: Source) {
  const db = new DatabaseSync(join(directory, "slack-cursors.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS positions(
    channel TEXT, thread TEXT, since TEXT NOT NULL, PRIMARY KEY(channel, thread)
  )`);
  const add = db.prepare("INSERT OR IGNORE INTO positions VALUES (?, ?, ?)");
  const advance = db.prepare("UPDATE positions SET since=? WHERE channel=? AND thread=?");
  const stamp = () => (Date.now() / 1000).toFixed(6);
  const initial = add.run("", "", stamp()).changes === 1;
  const start = String(db.prepare("SELECT since FROM positions WHERE channel='' AND thread=''").get()!.since);
  let first = !!initial;
  const stop = new AbortController();
  let active: Promise<void> | undefined;
  let queued = false;

  function remember(event: Event) {
    add.run(event.channel, "", start);
    if (event.thread && (event.thread !== event.ts || event.reason === "mention")) {
      add.run(event.channel, event.thread, start);
    }
  }

  async function recover(channel: string, thread: string, oldest: string, latest: string) {
    const events: Event[] = [];
    for await (const page of pages(stop.signal, cursor => source.messages({
      channel, thread, oldest, latest, inclusive: true, cursor, limit: 100,
    }))) {
      if (stop.signal.aborted) return;
      for (const message of page.messages ?? []) {
        if (!message.ts || !/^\d+\.\d+$/.test(message.ts) || Number(message.ts) < Number(oldest) ||
            Number(message.ts) > Number(latest) || (thread && message.ts === thread)) continue;
        if (!thread && message.reply_count) add.run(channel, message.ts, oldest);
        const event = fromSlack({
          team_id: identity.team,
          event: { ...message, type: "message", channel, thread_ts: thread || message.thread_ts },
        }, identity);
        if (!event) continue;
        events.push(event);
        if (!thread && event.thread && event.reason === "mention") add.run(channel, event.thread, oldest);
      }
    }
    // History pages arrive newest first. Apply a whole window in timestamp order.
    events.sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const event of events) inbox.receive(event);
    advance.run(latest, channel, thread);
  }

  async function scan() {
    if (first) { first = false; return; }
    const latest = stamp();
    for (const type of ["im", "public_channel", "private_channel"]) {
      add.run("", type, start);
      const since = String(db.prepare("SELECT since FROM positions WHERE channel='' AND thread=?").get(type)!.since);
      try {
        for await (const page of pages(stop.signal, cursor => source.channels(type, cursor))) {
          if (stop.signal.aborted) return;
          for (const item of page.channels ?? []) if (item.id) add.run(item.id, "", since);
        }
        advance.run(latest, "", type);
      } catch {
        if (stop.signal.aborted) return;
        console.error("Slack 会话列表不可用，继续补收已知会话", type);
      }
    }
    // Read channel history before enumerating threads discovered in that history.
    for (const isThread of [0, 1]) {
      const rows = db.prepare("SELECT * FROM positions WHERE channel!='' AND (thread!='')=?").all(isThread);
      for (const row of rows) {
        if (stop.signal.aborted) return;
        if (Number(row.since) >= Number(latest)) continue;
        try {
          await recover(String(row.channel), String(row.thread), String(row.since), latest);
        } catch {
          if (stop.signal.aborted) return;
          console.error("Slack 补收未完成，保留进度", row.channel, row.thread);
        }
      }
    }
    if (!stop.signal.aborted) await inbox.drain();
  }

  function connected() {
    if (stop.signal.aborted) return Promise.resolve();
    queued = true;
    return active ??= (async () => {
      while (queued && !stop.signal.aborted) {
        queued = false;
        await scan();
      }
    })().catch(() => console.error("Slack 补收异常，请检查本地存储"))
      .finally(() => { active = undefined; });
  }
  return {
    remember, connected,
    async close() {
      stop.abort();
      await active;
      db.close();
    },
  };
}
