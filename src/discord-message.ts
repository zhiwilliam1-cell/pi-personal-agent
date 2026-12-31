import { createHash } from "node:crypto";
import type { Event, Inbox, Upload, UploadFile } from "./channel.ts";
import type { Remote } from "./conversation.ts";
import { maxFile, type FetchFile } from "./attachments.ts";

export type DiscordMessage = {
  id: string; channel_id: string; guild_id?: string; type?: number; webhook_id?: string;
  author?: { id: string; bot?: boolean }; content?: string; edited_timestamp?: string;
  mentions?: { id: string }[]; referenced_message?: { author?: { id: string } };
  attachments?: { id: string; filename: string; size: number; content_type?: string; url: string }[];
  thread?: { id: string };
};
export type Rest = (method: "GET" | "POST" | "PUT", path: `/${string}`, body?: object, file?: Upload) => Promise<unknown>;
export const snowflake = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
const messageKey = (id: string) => "discord:message:" + id;

export function fromDiscord(m: DiscordMessage, identity: Remote, dm: boolean, edit = false): Event | undefined {
  if (m.author?.id !== identity.owner || m.author.bot || m.webhook_id || !snowflake(m.channel_id) ||
      !snowflake(m.id) || ![0, 19].includes(m.type ?? 0)) return;
  const files = m.attachments?.filter(a => snowflake(a.id)).slice(0, 20).map(a => ({
    id: [m.channel_id, m.id, a.id].join(":"), name: a.filename.slice(0, 240),
    mime: a.content_type?.split(";")[0].slice(0, 120) || "application/octet-stream", size: a.size,
  }));
  const text = m.content?.trim() ? m.content : files?.length ? "[附件]" : "";
  if (!text) return;
  const mention = m.mentions?.some(user => user.id === identity.bot) ||
    m.referenced_message?.author?.id === identity.bot || new RegExp("<@!?" + identity.bot + ">").test(text);
  const stamp = Date.parse(m.edited_timestamp ?? "");
  if (edit && !Number.isFinite(stamp)) return;
  return {
    id: messageKey(m.id) + (edit ? ":edit:" + stamp : ""),
    channel: "discord:" + m.channel_id, thread: m.thread?.id === m.id ? m.id : "",
    ts: m.id, text, files, reason: dm ? "direct" : mention ? "mention" : "ambient",
  };
}

export type Packet = {
  t: string; s?: number;
  d: DiscordMessage & {
    user_id?: string; emoji?: { name?: string }; ids?: string[];
    message_id?: string; user?: { id: string }; member?: { user?: { id: string } };
    message?: { id: string; author?: { id: string } }; token?: string; data?: { name?: string; custom_id?: string };
  };
};
export function storePacket(packet: Packet, identity: Remote, inbox: Inbox, session: string) {
  const { t, d } = packet;
  if (!snowflake(d.channel_id)) return;
  if (t === "MESSAGE_CREATE" || t === "MESSAGE_UPDATE") {
    const event = fromDiscord(d, identity, !d.guild_id, t === "MESSAGE_UPDATE");
    if (event) inbox.receive(event);
  } else if (t === "MESSAGE_DELETE" || t === "MESSAGE_DELETE_BULK") {
    for (const id of d.ids ?? [d.id]) if (snowflake(id)) inbox.withdraw(messageKey(id));
  } else if (["MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"].includes(t) &&
      d.user_id === identity.owner && snowflake(d.message_id)) {
    inbox.receive({ id: "discord:reaction:" + session + ":" + packet.s, channel: "discord:" + d.channel_id,
      ts: d.message_id, thread: "", reason: "ambient",
      text: (t.endsWith("ADD") ? "Added " : "Removed ") + (d.emoji?.name ?? "reaction") + " on " + d.message_id });
  } else if (t === "INTERACTION_CREATE" && (d.member?.user?.id ?? d.user?.id) === identity.owner &&
      snowflake(d.id) && [2, 3].includes(d.type ?? 0)) {
    const source = "discord:" + d.channel_id;
    const label = d.data?.name?.slice(0, 100) || "interaction";
    inbox.receive({ id: "discord:interaction:" + d.id, channel: source, ts: "", thread: "", text: label,
      reason: "activity", activity: { source, label, actionId: d.data?.custom_id?.slice(0, 100) ?? "",
        kind: d.type === 2 ? "command" : "interaction", message: "" } });
    return true;
  }
}

export const emoji = { eyes: "👀", heart: "❤️", thumbsup: "👍", thumbsdown: "👎", "+1": "👍", "-1": "👎",
  white_check_mark: "✅", fire: "🔥", wave: "👋", clap: "👏", tada: "🎉", thinking: "🤔", ok_hand: "👌" };

export function discordDelivery(rest: Rest) {
  return async (event: Event, kind: "react" | "send", value: string) => {
    const id = /^discord:([1-9]\d{0,19})$/.exec(event.channel)?.[1];
    if (!id || (event.thread && !snowflake(event.thread))) throw Error("Discord 目标无效");
    if (kind === "react") {
      const name = value.replace(/^:|:$/g, "");
      if (!Object.hasOwn(emoji, name) || !snowflake(event.ts)) throw Error("Discord 反应无效");
      const encoded = encodeURIComponent(emoji[name as keyof typeof emoji]);
      await rest("PUT", `/channels/${id}/messages/${event.ts}/reactions/${encoded}/@me`);
      return;
    }
    if (!value.trim() || value.length > 2000) throw Error("Discord 消息长度无效");
    const channel = event.thread || id;
    await rest("POST", `/channels/${channel}/messages`, {
      content: value, allowed_mentions: { parse: [], replied_user: false },
      nonce: createHash("sha256").update(event.id).digest("hex").slice(0, 24), enforce_nonce: true,
      message_reference: !event.thread && snowflake(event.ts) ?
        { channel_id: channel, message_id: event.ts, fail_if_not_exists: false } : undefined,
    });
  };
}

export function discordUpload(rest: Rest): UploadFile {
  return async (event, file) => {
    const id = /^discord:([1-9]\d{0,19})$/.exec(event.channel)?.[1];
    if (event.reason !== "direct" || !id || event.thread) throw Error("Discord 私聊目标无效");
    await rest("POST", `/channels/${id}/messages`, {
      allowed_mentions: { parse: [], replied_user: false },
      nonce: createHash("sha256").update(JSON.stringify([event.id, file.name])).digest("hex").slice(0, 24),
      enforce_nonce: true, attachments: [{ id: 0, filename: file.name }],
      message_reference: snowflake(event.ts) ?
        { channel_id: id, message_id: event.ts, fail_if_not_exists: false } : undefined,
    }, file);
  };
}

export function discordDownload(rest: Rest, request = fetch): FetchFile {
  return async (file, signal) => {
    const parts = file.id.split(":");
    if (parts.length !== 3 || !parts.every(snowflake)) throw Error("Discord 附件编号无效");
    const [channel, message, id] = parts;
    const m = await rest("GET", `/channels/${channel}/messages/${message}`) as DiscordMessage;
    const attachment = m.attachments?.find(a => a.id === id);
    if (!attachment || attachment.size > maxFile) throw Error("Discord 附件不可用");
    const url = new URL(attachment.url);
    if (url.origin !== "https://cdn.discordapp.com" || url.username || url.password ||
        !url.pathname.startsWith(`/attachments/${channel}/${id}/`)) throw Error("Discord 附件地址无效");
    const response = await request(url, { redirect: "error", signal });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxFile) {
      await response.body?.cancel();
      throw Error("附件下载失败");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxFile) throw Error("附件过大");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
}
