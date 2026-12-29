import type { ProfileSource } from "./profile.ts";
import { mailbox } from "./conversation.ts";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Event } from "./channel.ts";
import { runChannel } from "./runtime.ts";

// Local integration channel. No platform tokens or remote model calls.
function parseEvent(line: string): Event | { withdraw: string } {
  const row = JSON.parse(line);
  if (typeof row?.withdraw === "string" && row.withdraw) return { withdraw: row.withdraw };
  const { id, channel, thread = "", text, reason = "direct" } = row ?? {};
  if (![id, channel, text].every(value => typeof value === "string" && value.trim()) ||
      typeof thread !== "string" || id.startsWith("patrol:") ||
      !["direct", "mention", "ambient"].includes(reason)) throw Error("无效的消息事件");
  return { id, channel, thread, ts: id, text, reason };
}

export function events(directory: string, profile?: ProfileSource, signal?: AbortSignal, ready?: () => void) {
  return runChannel({
    async listen(inbox) {
      if (signal?.aborted) return;
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
      try {
        for await (const line of input) {
          if (signal?.aborted) break;
          if (!line.trim()) continue;
          const event = parseEvent(line);
          if (profile) {
            if ("withdraw" in event) event.withdraw = "event:" + event.withdraw;
            else {
              if (event.channel === "local") throw Error("local 为终端保留的渠道名");
              event.id = "event:" + event.id;
            }
          }
          if ("withdraw" in event) inbox.withdraw(event.withdraw);
          else inbox.receive(event);
          await inbox.drain();
        }
      } finally {
        input.close();
      }
    },
    async deliver({ id, channel, thread }, kind, value) {
      console.log(JSON.stringify({ id: profile && id.startsWith("event:") ? id.slice(6) : id, channel, thread, kind, value }));
    },
  }, { profile, ready, events: true, directory: profile ? mailbox(directory, true) : join(directory, "events-demo"), demo: true });
}
