import { Client, Events, GatewayIntentBits as Intents, REST } from "discord.js";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mailbox, type Remote } from "./conversation.ts";
import type { Channel, Inbox } from "./channel.ts";
import type { ProfileSource } from "./profile.ts";
import { runChannel } from "./runtime.ts";
import { discordDelivery, discordDownload, discordUpload, snowflake, storePacket, type Packet, type Rest } from "./discord-message.ts";
import { discordRecovery } from "./discord-recovery.ts";

export function serialStore(save: (packet: Packet) => void, wait = (ms: number) => sleep(ms)) {
  let tail = Promise.resolve();
  let stopping = false;
  let failure: unknown;
  return {
    accept(packet: Packet) {
      if (stopping) return;
      const copy = structuredClone(packet);
      tail = tail.then(async () => {
        if (failure) return;
        for (let delay = 100; ; delay = Math.min(5000, delay * 2)) {
          try { save(copy); return; } catch (error) {
            if (stopping) { failure = error; return; }
            console.error("Discord 写入失败，等待重试");
            await wait(delay);
          }
        }
      });
    },
    async close() {
      stopping = true;
      await tail;
      if (failure) throw Error("Discord 存储未完成，请检查本地磁盘");
    },
  };
}

export function discordChannel(client: Client, rest: Rest, directory: string, account: Remote, signal: AbortSignal,
  login: () => Promise<unknown>): Channel {
  let recovery: ReturnType<typeof discordRecovery> | undefined;
  let queue: ReturnType<typeof serialStore> | undefined;
  let session = "";
  const exit = Promise.withResolvers<void>();
  const abort = () => exit.resolve();
  let started = false;
  function refresh() {
    if (!recovery || signal.aborted) return;
    for (const c of client.channels.cache.values()) recovery.remember(c);
    void recovery.recover().catch(() => console.error("Discord 补收失败，进度已保留"));
  }
  function raw(packet: Packet) {
    if (packet.t === "READY" || packet.t.startsWith("MESSAGE_") || packet.t === "INTERACTION_CREATE")
      queue?.accept(packet);
  }
  function startQueue(inbox: Inbox) {
    return serialStore(packet => {
      const { t, d } = packet;
      if (t === "READY") {
        const ready = d as unknown as { session_id: string };
        session = createHash("sha256").update(ready.session_id).digest("hex").slice(0, 20);
        return;
      }
      // Partial guild edits sometimes omit guild_id. A cached guild channel
      // must never become a private message because that field was absent.
      const source = client.channels.cache.get(d.channel_id);
      if (!d.guild_id && source && !source.isDMBased()) d.guild_id = source.guildId;
      if (t === "MESSAGE_CREATE" && snowflake(d.channel_id) && d.author?.id === account.owner)
        recovery!.remember({ id: d.channel_id, type: d.guild_id ? source?.type ?? 0 : 1 });
      const key = d.data?.custom_id;
      if (t === "INTERACTION_CREATE" && d.type === 3 && key?.startsWith("once:")) {
        if (!snowflake(d.id) || !d.token || !/^[\w.-]+$/.test(d.token)) return;
        const answer = !d.guild_id && d.user?.id === account.owner && d.message?.author?.id === account.bot
          ? inbox.choose?.("discord:" + d.channel_id, key, d.message.id) : undefined;
        void rest("POST", `/interactions/${d.id}/${d.token}/callback`, answer ? {
          type: 7, data: { content: answer.text + "\n✓ " + answer.label, components: [], allowed_mentions: { parse: [] } },
        } : { type: 4, data: { content: "此按钮不可用", flags: 64 } })
          .catch(() => console.error("Discord 按钮更新失败"));
        return;
      }
      const acknowledge = storePacket(packet, account, inbox, session);
      if (acknowledge && d.token && /^[\w.-]+$/.test(d.token)) {
        void rest("POST", `/interactions/${d.id}/${d.token}/callback`, {
          type: 4, data: { content: "已记录操作", flags: 64, allowed_mentions: { parse: [] } },
        }).catch(() => console.error("Discord 交互确认失败"));
      }
    });
  }
  return {
    async ask(event, question) {
      const id = /^discord:([1-9]\d{0,19})$/.exec(event.channel)?.[1];
      if (!id || event.reason !== "direct") throw Error("Discord 私聊目标无效");
      await rest("POST", `/channels/${id}/messages`, {
        content: question.text, allowed_mentions: { parse: [] },
        nonce: createHash("sha256").update(question.buttons[0].id).digest("hex").slice(0, 24), enforce_nonce: true,
        components: [{ type: 1, components: question.buttons.map(b => ({
          type: 2, style: 2, label: b.label, custom_id: b.id,
        })) }],
      });
    },
    deliver: discordDelivery(rest), fetchFile: discordDownload(rest), uploadFile: discordUpload(rest),
    async start(inbox) {
      signal.throwIfAborted();
      recovery = discordRecovery(directory, account, inbox, rest);
      queue = startQueue(inbox);
      const ready = Promise.withResolvers<void>();
      signal.addEventListener("abort", abort, { once: true });
      client.on(Events.Raw, raw);
      client.on(Events.Error, () => console.error("Discord 连接异常"));
      client.on(Events.ShardError, () => console.error("Discord 分片连接异常"));
      client.on(Events.ShardReady, () => { if (started) refresh(); });
      client.on(Events.ShardResume, refresh);
      client.on(Events.Invalidated, abort);
      client.once(Events.ClientReady, () => {
        started = true;
        refresh();
        ready.resolve();
      });
      const timer = setTimeout(() => ready.reject(Object.assign(Error("Discord 连接超时"), { code: "channel_network" })), 30000);
      try {
        await Promise.race([login().then(() => ready.promise, () => { throw Error("Discord 登录失败，请检查令牌和 Gateway Intents"); }), exit.promise]);
      } finally { clearTimeout(timer); }
    },
    listen: () => exit.promise,
    async stop() {
      signal.removeEventListener("abort", abort);
      client.off(Events.Raw, raw);
      client.off(Events.ShardResume, refresh);
      started = false;
      try { await queue?.close(); } finally {
        try { await recovery?.close(); } finally { await client.destroy(); }
      }
    },
  };
}

export async function discord(root: string, profile: ProfileSource, signal = new AbortController().signal, ready?: () => void) {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  const owner = process.env.DISCORD_OWNER_ID?.trim();
  if (!token || !snowflake(owner)) throw Error("请检查 DISCORD_BOT_TOKEN 和 DISCORD_OWNER_ID");
  const api = new REST({ version: "10", retries: 0, timeout: 15000 }).setToken(token);
  const rest: Rest = async (method, path, body, file) => {
    try {
      if (method === "GET") return await api.get(path, { signal });
      if (method === "PUT") return await api.put(path, { body, signal });
      return await api.post(path, { body, signal,
        files: file ? [{ name: file.name, data: Buffer.from(file.bytes) }] : undefined,
      });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 503;
      throw Object.assign(Error("Discord API 请求失败 " + status), {
        code: status === 429 ? "channel_rate_limit" : status >= 500 ? "channel_network" : "channel_rejected",
      });
    }
  };
  const me = await rest("GET", "/users/@me") as { id: string; bot: boolean };
  if (!me.bot || !snowflake(me.id) || me.id === owner) throw Error("Discord 身份无效");
  const remote: Remote = { platform: "discord", owner, bot: me.id };
  const client = new Client({ intents: [Intents.Guilds, Intents.GuildMessages, Intents.DirectMessages,
    Intents.MessageContent, Intents.GuildMessageReactions, Intents.DirectMessageReactions] });
  const directory = mailbox(root, false);
  const channel = discordChannel(client, rest, directory, remote, signal, () => client.login(token));
  await runChannel(channel, { remote, profile, demo: false, directory, ready });
}
