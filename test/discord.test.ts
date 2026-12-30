import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Events } from "discord.js";
import type { Event, Inbox } from "../src/channel.ts";
import { fromDiscord, discordDelivery, discordDownload, storePacket, type Packet, type Rest } from "../src/discord-message.ts";
import { discordRecovery } from "../src/discord-recovery.ts";
import { serialStore, discordChannel } from "../src/discord.ts";

const account = { platform: "discord" as const, bot: "33", owner: "11" };
const post = { channel_id: "44", id: "55", guild_id: "77", author: { id: "11" }, content: "hello" };
const packet = { t: "MESSAGE_CREATE", d: post, s: 1 };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "discord-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const received: Event[] = [];
  const withdrawn: string[] = [];
  const inbox: Inbox = { receive: e => received.push(e), withdraw: id => withdrawn.push(id), async drain() {} };
  return { dir, received, withdrawn, inbox };
}

test("Discord filters authors, recognizes mentions and replies, ignores system thread starters", () => {
  const read = (fields: object) => fromDiscord({ ...post, ...fields }, account, false);
  assert.equal(read({ author: { id: "12" } }), undefined);
  assert.equal(read({ webhook_id: "2" }), undefined);
  assert.equal(read({ type: 18 }), undefined);
  assert.equal(read({ type: 21 }), undefined);
  assert.equal(read({})?.reason, "ambient");
  assert.equal(read({ content: "<@!33> hello" })?.reason, "mention");
  assert.equal(read({ type: 19, referenced_message: { author: { id: "33" } } })?.reason, "mention");
  assert.equal(read({ thread: { id: "55" } })?.thread, "55");
  assert.equal(fromDiscord(post, account, true)?.reason, "direct");
});

test("Discord edit IDs retain milliseconds, withdrawals and reactions have independent IDs", t => {
  const { inbox, withdrawn, received } = fixture(t);
  const accept = (p: Packet) => storePacket(p, account, inbox, "session");
  for (const ms of ["001", "002"]) accept({ t: "MESSAGE_UPDATE", d: { ...post, edited_timestamp: "2026-01-10T12:00:00." + ms + "Z" } });
  assert.notEqual(received[0].id, received[1].id);
  accept({ t: "MESSAGE_REACTION_ADD", s: 12, d: { ...post, user_id: "11", message_id: "55", emoji: { name: "👀" } } });
  assert.equal(received[2].reason, "ambient");
  accept({ t: "MESSAGE_DELETE_BULK", d: { ...post, ids: ["55", "66"] } });
  assert.deepEqual(withdrawn, ["discord:message:55", "discord:message:66"]);
});

test("ordered store copies packets, retries the head before later packets and drains on stop", async () => {
  const writes: string[] = [];
  let attempts = 0;
  const ready = Promise.withResolvers<void>();
  const queue = serialStore(p => {
    if (!attempts++) throw Error("busy");
    writes.push(p.d.content!);
  }, async () => { ready.resolve(); });
  const first = structuredClone(packet);
  queue.accept(first);
  first.d.content = "changed";
  queue.accept(first);
  await ready.promise;
  await queue.close();
  queue.accept(packet);
  assert.deepEqual(writes, ["hello", "changed"]);
});

test("Discord dispatch and private interaction receipt pass through a real Client event emitter", async t => {
  const { inbox, received, dir } = fixture(t);
  const client = new Client({ intents: [] });
  const signal = new AbortController();
  const calls: string[] = [];
  const channel = discordChannel(client, async (method, path) => {
    if (method === "POST") {
      assert.equal(received.at(-1)?.reason, "activity");
      calls.push(path);
    }
    return [];
  }, dir, account, signal.signal, async () => {
    client.emit(Events.Raw, { t: "READY", d: { session_id: "id" } });
    client.emit(Events.ClientReady, client as Client<true>);
    client.emit(Events.Raw, { ...packet, d: { ...post, guild_id: undefined } });
    client.emit(Events.Raw, { t: "INTERACTION_CREATE", d: { ...post, type: 2, user: post.author, token: "secret", data: { name: "cmd" } } });
  });
  await channel.start!(inbox);
  signal.abort();
  await channel.listen(inbox);
  await channel.stop!();
  assert.equal(received[0].reason, "direct");
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(received).includes("secret"));
  assert.equal(client.listenerCount(Events.Raw), 0);
});

test("Discord reply destinations, stable nonce, suppressed mentions, reaction names and bounds", async () => {
  const requests: { path: string; body?: object }[] = [];
  const send = discordDelivery(async (_, path, body) => { requests.push({ path, body }); });
  const event = fromDiscord(post, account, false)!;
  await send(event, "send", "@everyone");
  await send(event, "send", "@everyone");
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].path, "/channels/44/messages");
  assert.deepEqual(requests[0].body, { content: "@everyone", allowed_mentions: { parse: [], replied_user: false },
    nonce: (requests[0].body as { nonce: string }).nonce, enforce_nonce: true,
    message_reference: { channel_id: "44", message_id: "55", fail_if_not_exists: false } });
  await send({ ...event, thread: "55" }, "send", "thread");
  assert.equal(requests[2].path, "/channels/55/messages");
  await send(event, "react", ":eyes:");
  await send(event, "react", "eyes");
  assert.equal(requests[3].path, requests[4].path);
  assert.match(requests[3].path, /reactions\/%F0%9F%91%80\/@me$/);
  await assert.rejects(send(event, "send", "x".repeat(2001)));
  await assert.rejects(send({ ...event, channel: "telegram:44" }, "send", "x"));
});

test("CDN URLs are refreshed on demand and restricted to the original attachment", async () => {
  const item = { id: "88", filename: "a.md", size: 2, url: "https://cdn.discordapp.com/attachments/44/88/a.md?token=signed" };
  const m = { ...post, content: "", attachments: [item] };
  const event = fromDiscord(m, account, false)!;
  assert.ok(!JSON.stringify(event).includes("signed"));
  const get = discordDownload(async () => m, async (_, init) => {
    assert.equal(init?.redirect, "error");
    return new Response("hi");
  });
  const read = () => get(event.files![0], new AbortController().signal);
  assert.equal(Buffer.from(await read()).toString(), "hi");
  item.url = "https://untrusted.invalid/attachments/44/88/a.md";
  await assert.rejects(read());
});

test("restart after failed pagination retains the gap despite newer live traffic and discovers archived threads", async t => {
  const { dir, received, inbox } = fixture(t);
  const start = Date.UTC(2026, 1, 1);
  const id = (sec: number) => String(BigInt(start + sec * 1000 - 1420070400000) << 22n);
  let now = start;
  let fail = true;
  const rest: Rest = async (_, path) => {
    if (path.includes("archived")) return { has_more: false, threads: [{ id: "66", type: 11,
      thread_metadata: { archive_timestamp: new Date(start + 2000).toISOString() } }] };
    if (path.includes("/66/")) return [{ ...post, channel_id: "66", id: id(3) }];
    if (path.endsWith("=" + id(101))) {
      if (fail) throw Error("second page unavailable");
      return [{ ...post, id: id(1) }];
    }
    return Array.from({ length: 100 }, (_, i) => ({ ...post, id: id(200 - i) }));
  };
  const open = () => discordRecovery(dir, account, inbox, rest, () => now);
  let scan = open();
  scan.remember({ id: "44", type: 0 });
  now += 300000;
  await scan.recover();
  assert.ok(received.some(e => e.channel === "discord:66"));
  scan.remember({ id: "44", type: 0 });
  inbox.receive(fromDiscord({ ...post, id: id(301) }, account, false)!);
  await scan.close();
  fail = false;
  now += 10000;
  scan = open();
  try { await scan.recover(); } finally { await scan.close(); }
  const recovered = received.filter(e => e.channel === "discord:44").slice(1);
  assert.equal(recovered.length, 101);
  assert.equal(recovered[0].ts, id(1));
  assert.equal(recovered.at(-1)?.ts, id(200));
});
