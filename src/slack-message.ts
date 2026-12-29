import { slackFiles, type SlackFile } from "./slack-files.ts";
import type { Event } from "./channel.ts";

export type Identity = { team: string; owner: string; bot: string };
type Envelope = {
  team_id?: string;
  event?: {
    files?: SlackFile[];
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
      e.user === identity.bot || e.bot_id || (e.subtype && e.subtype !== "file_share") || !e.channel || !e.ts ||
      (e.type !== "message" && e.type !== "app_mention")) return;
  const files = slackFiles(e.files);
  if (!e.text?.trim() && !files.length) return;
  const dm = e.channel_type === "im" || e.channel.startsWith("D");
  const mention = e.type === "app_mention" || e.text?.includes(`<@${identity.bot}>`);
  return {
    // Slack may deliver both message and app_mention for one post.
    id: e.channel + ":" + e.ts, channel: e.channel, ts: e.ts,
    thread: e.thread_ts ?? (dm ? "" : e.ts), text: e.text?.trim() ? e.text : "[附件]",
    ...(files.length ? { files } : {}),
    reason: dm ? "direct" : mention ? "mention" : "ambient",
  };
}
