import type { UploadFile } from "./channel.ts";
import { slackDownload } from "./slack-files.ts";
import { mailbox } from "./conversation.ts";
import { handleActivity, slackChoice } from "./slack-activity.ts";
import type { ProfileSource } from "./profile.ts";
import { join } from "node:path";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { runChannel } from "./runtime.ts";
import { fromSlack, withdrawnId } from "./slack-message.ts";
import { slackRecovery } from "./slack-recovery.ts";

export { fromSlack, withdrawnId };

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw Error("请设置 " + name);
  return value;
}

export function slackUpload(upload: WebClient["files"]["uploadV2"]): UploadFile {
  return async (event, file) => {
    if (event.reason !== "direct" || !/^D[A-Z0-9]+$/.test(event.channel)) throw Error("Slack 私聊目标无效");
    const args = { channel_id: event.channel, filename: file.name, file: Buffer.from(file.bytes) };
    const result = await upload(event.thread ? { ...args, thread_ts: event.thread } : args);
    if (!result.ok) throw Error("Slack 文件上传未确认");
  };
}

export async function slack(directory: string, profile?: ProfileSource, signal?: AbortSignal, ready?: () => void) {
  const owner = required("SLACK_OWNER_ID");
  const appToken = required("SLACK_APP_TOKEN");
  const token = required("SLACK_BOT_TOKEN");
  const responsibilities = process.env.SLACK_RESPONSIBILITIES?.trim();
  const web = new WebClient(token, { timeout: 30000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true });
  const auth = await web.auth.test();
  if (signal?.aborted) return;
  if (!auth.team_id || !auth.user_id || !/^[A-Z0-9]+$/.test(owner)) throw Error("请检查 Slack 身份配置");
  const identity = { team: auth.team_id, bot: auth.user_id, owner };
  const socket = new SocketModeClient({ appToken, clientOptions: { timeout: 30000, retryConfig: { retries: 0 } } });
  let disconnecting: Promise<void> | undefined;
  const disconnect = () => disconnecting ??= socket.disconnect();
  const data = join(directory, "slack", identity.team, identity.bot, owner);
  let recovery: ReturnType<typeof slackRecovery> | undefined;
  return runChannel({
    async ask(event, question) {
      if (event.reason !== "direct" || !/^D[A-Z0-9]+$/.test(event.channel)) throw Error("Slack 私聊目标无效");
      await web.chat.postMessage({
        channel: event.channel, thread_ts: event.thread || undefined, text: question.text, mrkdwn: false,
        blocks: [
          { type: "section", text: { type: "plain_text", text: question.text } },
          { type: "actions", elements: question.buttons.map(b => ({
            type: "button", action_id: b.id, text: { type: "plain_text", text: b.label },
          })) },
        ],
      });
    },
    fetchFile: slackDownload(token),
    uploadFile: slackUpload(web.files.uploadV2),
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
      recovery = slackRecovery(data, identity, app, {
        channels: (types, cursor) => web.users.conversations({ types, exclude_archived: true, limit: 200, cursor }),
        messages: ({ thread, ...params }) => thread
          ? web.conversations.replies({ ...params, ts: thread })
          : web.conversations.history(params),
      });
      socket.on("connected", () => { void recovery?.connected(); });
      socket.on("slack_event", async request => {
        try {
          if (request.type === "interactive" || request.type === "slash_commands") {
            if (request.type === "interactive" && request.body.actions?.[0]?.action_id?.startsWith("once:")) {
              const update = slackChoice(request, identity, app);
              await request.ack();
              if (update) await web.chat.update({ ...update, blocks: [{ type: "section", text: { type: "plain_text", text: update.text } }] });
              return;
            }
            await handleActivity(request, identity, app);
            return;
          }
          const { body, ack } = request;
          const deleted = withdrawnId(body, identity);
          if (deleted) app.withdraw(deleted);
          const event = fromSlack(body, identity);
          if (event) {
            recovery?.remember(event);
            app.receive(event);
          }
          await ack();
          if (event) await app.drain();
        } catch {
          console.error("Slack 事件处理异常，请检查存储和连接。");
        }
      });
      socket.on("error", () => console.error("Slack 连接异常"));
      const cancel = () => { void disconnect(); };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        await socket.start();
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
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
    async stop() {
      try { await disconnect(); } finally { await recovery?.close(); }
    },
  }, { profile, ready, directory: profile ? mailbox(directory, false) : data, slack: identity, demo: false, responsibilities });
}
