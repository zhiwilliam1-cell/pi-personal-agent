import type { Event } from "./channel.ts";
import type { Remote } from "./conversation.ts";

type User = { id: number; is_bot?: boolean };
type Chat = { id: number; type: string; is_forum?: boolean };
type File = { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
type Message = {
  message_id: number; chat: Chat; from?: User; sender_chat?: Chat;
  text?: string; caption?: string; reply_to_message?: { from?: User };
  message_thread_id?: number; is_topic_message?: boolean; forum_topic_created?: { name: string };
  photo?: File[]; document?: File; video?: File; audio?: File; voice?: File;
  migrate_to_chat_id?: number; migrate_from_chat_id?: number;
};
export type Update = {
  callback_query?: { id: string; from: User; data?: string; message?: Message };
  update_id: number; message?: Message;
  message_reaction?: { chat: Chat; user?: User; message_id: number; new_reaction: { emoji?: string }[] };
};
export type TelegramIdentity = Remote & { username: string };

export function fromTelegram(update: Update, account: TelegramIdentity): Event | undefined {
  const m = update.message;
  const r = update.message_reaction;
  const user = m?.from ?? r?.user;
  const chat = m?.chat ?? r?.chat;
  const mid = m?.message_id ?? r?.message_id;
  if (!chat || !Number.isSafeInteger(chat.id) || !mid || !Number.isSafeInteger(mid) ||
      !["private", "group", "supergroup"].includes(chat.type)) return;
  const direct = chat.type === "private";
  if (direct && String(chat.id) !== account.owner) return;
  const migration = m?.migrate_to_chat_id || m?.migrate_from_chat_id;
  if (!migration && (m?.sender_chat || user?.is_bot || String(user?.id) !== account.owner)) return;
  const channel = "telegram:" + chat.id;
  const thread = m?.forum_topic_created ? String(mid) :
    (m?.is_topic_message || chat.is_forum) && m?.message_thread_id ? String(m.message_thread_id) : "";
  const event = { channel, thread, ts: String(mid), id: "tg:" + account.bot + ":" + update.update_id };
  if (migration) return { ...event, reason: "activity",
    text: (m?.migrate_to_chat_id ? "Moved to " : "Migrated from ") + "telegram:" + migration };
  if (r) {
    const emoji = r.new_reaction.map(x => x.emoji).filter(Boolean).join(" ");
    return { ...event, reason: "ambient", text: "Reaction on message " + mid + ": " + (emoji || "removed") };
  }
  if (!m) return;
  const image = m.photo?.at(-1);
  const file = image ?? m.document ?? m.video ?? m.audio ?? m.voice;
  const files = file && /^[\w-]{1,1024}$/.test(file.file_id) ? [{
    id: file.file_id, name: file.file_name?.slice(0, 240) || (image ? "photo.jpg" : "attachment"),
    mime: image ? "image/jpeg" : file.mime_type?.slice(0, 120) || "application/octet-stream",
    size: file.file_size,
  }] : undefined;
  const text = m.text || m.caption || m.forum_topic_created?.name || (files ? "[附件]" : "");
  if (!text.trim()) return;
  const addressed = String(m.reply_to_message?.from?.id) === account.bot ||
    new RegExp("(^|[^a-z0-9_])@" + account.username + "(?![a-z0-9_])", "i").test(text);
  return { ...event, text, files, reason: direct ? "direct" : addressed ? "mention" : "ambient" };
}

export function richText(value: string) {
  let fence = "";
  const lines = value.split("\n");
  return lines.map((line, i) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = "";
      return line;
    }
    if (fence || !line.trim() || !lines[i+1]?.trim() || /^\s*[|<]/.test(line) || /  $/.test(line)) return line;
    return line + "  ";
  }).join("\n");
}
