import { createHash } from "node:crypto";
import { globSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Event, Inbox } from "./channel.ts";
import type { Identity } from "./slack-message.ts";

type Body = {
  team_id?: string; user_id?: string; channel_id?: string;
  team?: { id?: string }; user?: { id?: string }; channel?: { id?: string };
  type?: string; command?: string; text?: string; trigger_id?: string;
  container?: { message_ts?: string }; message?: { ts?: string };
  actions?: { action_id?: string; action_ts?: string }[];
};

type Request = {
  type: string;
  body: Body;
  envelope_id: string;
  accepts_response_payload?: boolean;
  ack(response?: Record<string, unknown>): Promise<void>;
};

export function activity(request: Request, identity: Identity): Event | undefined {
  const { type, body } = request;
  const slash = type === "slash_commands";
  if (!slash && type !== "interactive") return;
  if ((body.team?.id ?? body.team_id) !== identity.team ||
      (body.user?.id ?? body.user_id) !== identity.owner || identity.owner === identity.bot) return;
  const source = body.channel?.id ?? body.channel_id ?? "";
  const label = slash ? body.command : body.type;
  if (typeof label !== "string" || !/^\/?[\w.-]{1,100}$/.test(label) || typeof source !== "string") return;
  const action = Array.isArray(body.actions) ? body.actions[0] : undefined;
  const ts = body.message?.ts ?? body.container?.message_ts;
  const message = typeof ts === "string" && /^\d+\.\d+$/.test(ts) ? ts : "";
  const actionId = typeof action?.action_id === "string" && /^[\w.:-]{1,100}$/.test(action.action_id)
    ? action.action_id : "";
  const key = body.trigger_id || action?.action_ts || request.envelope_id;
  if (!key) return;
  const hash = createHash("sha256").update(JSON.stringify([type, source, label, key, message, actionId])).digest("hex");
  const ask = slash && label === "/pi" && typeof body.text === "string"
    ? /^ask\s+([\s\S]+)$/.exec(body.text.trim())?.[1]?.trim() : undefined;
  // Slack can invoke slash commands from unrelated channels or DMs. Address
  // the owner explicitly and keep their private command session separate.
  return {
    id: "activity:" + hash, channel: ask ? identity.owner : source, thread: "", ts: "",
    reason: ask ? "command" : "activity", text: ask || label,
    activity: { source, label, actionId, message, kind: slash ? "command" : "interaction" },
  };
}

export function slackChoice(request: Request, identity: Identity, inbox: Inbox) {
  const event = activity(request, identity);
  const a = event?.activity;
  if (request.type !== "interactive" || !a?.actionId.startsWith("once:") ||
      !/^D[A-Z0-9]+$/.test(a.source) || !a.message) return;
  const answer = inbox.choose?.(a.source, a.actionId, a.message);
  if (answer) return { channel: a.source, ts: a.message, text: answer.text + "\n✓ " + answer.label };
}

export async function handleActivity(request: Request, identity: Identity, inbox: Inbox) {
  const event = activity(request, identity);
  if (event) inbox.receive(event);
  const response = request.accepts_response_payload && event?.activity?.label === "/pi"
    ? { response_type: "ephemeral", text: event.reason === "command"
      ? "已收到，助手将通过私信回复。" : "用法：/pi ask 你的问题" }
    : undefined;
  await request.ack(response);
  if (event?.reason === "command") await inbox.drain();
}

// Local metadata only. Neither the question nor the original Slack payload is printed.
export function recentActivity(directory: string) {
  const rows = [];
  const seen = new Set<string>();
  for (const file of [...globSync("terminal/gateway.sqlite", { cwd: directory }), ...globSync("slack/*/*/*/gateway.sqlite", { cwd: directory })]) {
    const db = new DatabaseSync(join(directory, file), { readOnly: true });
    try {
      for (const row of db.prepare(`SELECT id, due, state, json_extract(event,'$.activity') AS activity
        FROM inbox WHERE json_extract(event,'$.activity') IS NOT NULL ORDER BY due DESC,rowid DESC LIMIT 20`).all()) {
        if (seen.has(String(row.id))) continue;
        seen.add(String(row.id));
        rows.push({ at: Number(row.due), state: row.state, ...JSON.parse(String(row.activity)) });
      }
    } finally { db.close(); }
  }
  return rows.sort((a, b) => b.at - a.at).slice(0, 20);
}
