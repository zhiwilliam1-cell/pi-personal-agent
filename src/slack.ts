import type { ProfileSource } from "./profile.ts";
import { join } from "node:path";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import type { Event } from "./channel.ts";
import { runChannel } from "./runtime.ts";

type Identity = { team: string; owner: string; bot: string };
type Envelope = {
  team_id?: string;
  event?: {
    deleted_ts?: string; previous_message?: { user?: string };
    type?: string; bot_id?: string; subtype?: string; user?: string; text?: string;
    channel?: string; channel_type?: string; ts?: string; thread_ts?: string;
  };
};

export function withdrawnId(body: Envelope, identity: Identity) {
  const e = body.event;
  if (body.team_id !== identity.team || e?.type !== "message" || e.subtype !== "message_deleted" ||
      e.previous_message?.user !== identity.owner || !e.channel || !e.deleted_ts) return;
  return e.channel + ":" + e.deleted_ts;
}

export function fromSlack(body: Envelope, identity: Identity): Event | undefined {
  const e = body.event;
  if (body.team_id !== identity.team || !e || e.user !== identity.owner ||
      e.user === identity.bot || e.bot_id || e.subtype || !e.channel || !e.ts || !e.text?.trim() ||
      (e.type !== "message" && e.type !== "app_mention")) return;
  const dm = e.channel_type === "im" || e.channel.startsWith("D");
  const mention = e.type === "app_mention" || e.text.includes(`<@${identity.bot}>`);
  return {
    // Slack may deliver both message and app_mention for one post.
    id: e.channel + ":" + e.ts, channel: e.channel, ts: e.ts,
    thread: e.thread_ts ?? (dm ? "" : e.ts), text: e.text,
    reason: dm ? "direct" : mention ? "mention" : "ambient",
  };
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw Error("请设置 " + name);
  return value;
}

export async function slack(directory: string, profile?: ProfileSource, signal?: AbortSignal) {
  const owner = required("SLACK_OWNER_ID");
  const appToken = required("SLACK_APP_TOKEN");
  const token = required("SLACK_BOT_TOKEN");
  const responsibilities = process.env.SLACK_RESPONSIBILITIES?.trim();
  const web = new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true });
  const auth = await web.auth.test();
  if (!auth.team_id || !auth.user_id || !/^[A-Z0-9]+$/.test(owner)) throw Error("请检查 Slack 身份配置");
  const identity = { team: auth.team_id, bot: auth.user_id, owner };
  const socket = new SocketModeClient({ appToken });
  return runChannel({
    deliver: async (event, kind, value) => {
      if (kind === "react") {
        await web.reactions.add({ channel: event.channel, timestamp: event.ts, name: value });
      } else {
        await web.chat.postMessage({
          channel: event.channel, thread_ts: event.thread || undefined, text: value,
          mrkdwn: false, unfurl_links: false, unfurl_media: false,
        });
      }
    },
    async start(app) {
      socket.on("slack_event", async ({ body, ack }) => {
        try {
          const deleted = withdrawnId(body, identity);
          if (deleted) app.withdraw(deleted);
          const event = fromSlack(body, identity);
          if (event) app.receive(event);
          await ack();
          if (event) await app.drain();
        } catch {
          console.error("Slack 事件处理异常，请检查存储和连接。");
        }
      });
      socket.on("error", () => console.error("Slack 连接异常"));
      await socket.start();
      console.error("Slack 已连接");
    },
    async listen() {
      if (signal?.aborted) return;
      await new Promise<void>(resolve => {
        const stop = () => {
          signal?.removeEventListener("abort", stop);
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        signal?.addEventListener("abort", stop, { once: true });
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
    },
    stop: () => socket.disconnect(),
  }, { profile, directory: join(directory, "slack", identity.team, identity.bot, owner), demo: false, responsibilities });
}
