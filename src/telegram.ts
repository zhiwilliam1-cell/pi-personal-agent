import { setTimeout as sleep } from "node:timers/promises";
import { mailbox } from "./conversation.ts";
import { maxFile } from "./attachments.ts";
import type { Channel } from "./channel.ts";
import type { ProfileSource } from "./profile.ts";
import { runChannel } from "./runtime.ts";
import { fromTelegram, richText, type Update } from "./telegram-message.ts";

const reactions: Record<string, string> = {
  eyes: "👀", heart: "❤", fire: "🔥", clap: "👏", tada: "🎉", thinking: "🤔",
  thumbs_up: "👍", thumbsup: "👍", "+1": "👍", thumbsdown: "👎", "-1": "👎", ok_hand: "👌",
};
class Failure extends Error {
  code: string;
  retryAfter: number;
  status: number;
  migrated?: number;
  constructor(status: number, after?: number, migrated?: number) {
    super("Telegram 请求失败 " + status + (migrated ? "，群组已迁移至 telegram:" + migrated : ""));
    this.status = status;
    this.migrated = migrated;
    this.retryAfter = Math.max(1, Math.min(3600, Number(after) || 1));
    this.code = status === 429 ? "channel_rate_limit" : status >= 500 ? "channel_network" : "channel_rejected";
  }
}

export async function connectTelegram(token: string, owner: string, signal: AbortSignal, request = fetch,
  wait: (ms: number) => Promise<void> = (ms: number) => sleep(ms, undefined, { signal })) {
  if (!/^[1-9]\d*:[\w-]+$/.test(token) || !/^[1-9]\d{0,15}$/.test(owner) || !Number.isSafeInteger(Number(owner)))
    throw Error("请检查 TELEGRAM_BOT_TOKEN 和 TELEGRAM_OWNER_ID");
  const base = "https://api.telegram.org/";
  async function call(method: string, body: object, abort = signal) {
    try {
      const response = await request(base + "bot" + token + "/" + method, {
        method: "POST", redirect: "error",
        headers: body instanceof FormData ? undefined : { "content-type": "application/json" },
        signal: AbortSignal.any([abort, AbortSignal.timeout(method === "getUpdates" ? 40000 : 15000)]),
        body: body instanceof FormData ? body : JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Failure(data.error_code || response.status,
        data.parameters?.retry_after, data.parameters?.migrate_to_chat_id);
      return data.result;
    } catch (error) {
      // Network exceptions may include the full URL with the bot token.
      if (error instanceof Failure) throw error;
      throw new Failure(503);
    }
  }
  const me = await call("getMe", {});
  if (!me?.is_bot || !Number.isSafeInteger(me.id) || String(me.id) !== token.split(":")[0] ||
      !/^[\w]{1,64}$/.test(me.username ?? "")) throw Error("Telegram 身份无效");
  const account = { platform: "telegram" as const, bot: String(me.id), username: String(me.username), owner };
  const channel: Channel = {
    async ask(event, question) {
      if (event.channel !== "telegram:" + owner || event.reason !== "direct") throw Error("Telegram 私聊目标无效");
      await call("sendMessage", {
        chat_id: owner, text: question.text, message_thread_id: event.thread ? Number(event.thread) : undefined,
        reply_markup: { inline_keyboard: question.buttons.map(b => [{ text: b.label, callback_data: b.id }]) },
      });
    },
    async listen(inbox) {
      let offset: number | undefined;
      let backoff = 1000;
      while (!signal.aborted) {
        let updates: Update[];
        try {
          updates = await call("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "message_reaction", "callback_query"] });
          if (!Array.isArray(updates)) throw new Failure(503);
          backoff = 1000;
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof Failure) || error.code === "channel_rejected") throw error;
          try { await wait(Math.max(backoff, error.retryAfter * 1000)); } catch (cause) {
            if (!signal.aborted) throw cause;
          }
          backoff = Math.min(backoff * 2, 60000);
          continue;
        }
        for (const update of updates) {
          if (signal.aborted) return;
          if (!Number.isSafeInteger(update.update_id)) throw Error("Telegram 更新编号无效");
          const query = update.callback_query;
          if (query) {
            const msg = query.message;
            const answer = String(query.from.id) === owner && msg?.chat.type === "private" &&
              String(msg.chat.id) === owner && String(msg.from?.id) === account.bot && query.data
              ? inbox.choose?.("telegram:" + owner, query.data, String(msg.message_id)) : undefined;
            void call("answerCallbackQuery", { callback_query_id: query.id,
              text: answer ? "已选择 " + answer.label : "此按钮不可用" }).catch(() => {});
            if (answer && msg) void call("editMessageText", {
              chat_id: owner, message_id: msg.message_id, text: answer.text + "\n✓ " + answer.label,
              reply_markup: { inline_keyboard: [] },
            }).catch(() => console.error("Telegram 按钮更新失败"));
          }
          const event = fromTelegram(update, account);
          if (event) inbox.receive(event);
          // A higher offset is sent only after the synchronous durable insert.
          offset = update.update_id + 1;
        }
        if (updates.length) void inbox.drain().catch(() => console.error("Telegram 队列处理失败"));
      }
    },
    async fetchFile(file, abort) {
      const info = await call("getFile", { file_id: file.id }, abort);
      const path = info?.file_path;
      if (typeof path !== "string" || !/^[\w./-]+$/.test(path) || path.includes("..") || info.file_size > maxFile)
        throw Error("Telegram 文件不可用");
      try {
        const res = await request(base + "file/bot" + token + "/" + path, { signal: abort, redirect: "error" });
        if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxFile) {
          await res.body?.cancel();
          throw Error();
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of res.body) {
          size += chunk.byteLength;
          if (size > maxFile) throw Error();
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      } catch { throw Error("Telegram 文件下载失败"); }
    },
    async uploadFile(event, file) {
      if (event.reason !== "direct" || event.channel !== "telegram:" + owner) throw Error("Telegram 私聊目标无效");
      const form = new FormData();
      form.set("chat_id", owner);
      if (event.thread) form.set("message_thread_id", event.thread);
      if (event.ts) form.set("reply_parameters", JSON.stringify({ message_id: Number(event.ts) }));
      form.set("document", new Blob([Uint8Array.from(file.bytes)], { type: "application/octet-stream" }), file.name);
      await call("sendDocument", form);
    },
    async deliver(event, kind, value) {
      const chat = /^telegram:(-?[1-9]\d*)$/.exec(event.channel)?.[1];
      if (!chat || (!chat.startsWith("-") && chat !== owner)) throw Error("Telegram 目标无效");
      const chat_id = Number(chat);
      if (kind === "react") {
        if (!Object.hasOwn(reactions, value) || !event.ts) throw Error("Telegram 不支持此反应");
        await call("setMessageReaction", { chat_id, message_id: Number(event.ts),
          reaction: [{ type: "emoji", emoji: reactions[value] }] });
        return;
      }
      if (!value.trim() || value.length > 32768) throw Error("Telegram 消息长度无效");
      const destination = {
        chat_id, message_thread_id: event.thread ? Number(event.thread) : undefined,
        reply_parameters: event.ts ? { message_id: Number(event.ts),
          allow_sending_without_reply: event.thread || chat_id > 0 ? true : undefined } : undefined,
      };
      try {
        await call("sendRichMessage", { ...destination, rich_message: { markdown: richText(value) } });
      } catch (error) {
        // Only an explicit rejection permits a fallback. Never retry an ambiguous send.
        if (!(error instanceof Failure) || error.migrated || ![400, 404].includes(error.status)) throw error;
        const chars = Array.from(value);
        for (let i = 0; i < chars.length; i += 4096)
          await call("sendMessage", { ...destination, parse_mode: "MarkdownV2",
            text: chars.slice(i, i + 4096).map(c => /[\\_*[\]()~`>#+=|{}.!-]/.test(c) ? "\\" + c : c).join("") });
      }
    },
  };
  return { account, channel };
}

export async function telegram(directory: string, profile: ProfileSource, signal = new AbortController().signal, ready?: () => void) {
  const { account, channel } = await connectTelegram(process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "",
    process.env.TELEGRAM_OWNER_ID?.trim() ?? "", signal);
  await runChannel(channel, { directory: mailbox(directory, false), profile, remote: account, ready, demo: false });
}
