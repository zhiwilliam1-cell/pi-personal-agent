import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client, Events } from "discord.js";
import { setupMailbox, enqueue } from "../src/mailbox.ts";
import { choices, type Question } from "../src/choices.ts";
import { gateway, type Event } from "../src/gateway.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { mailbox } from "../src/conversation.ts";
import { slackChoice } from "../src/slack-activity.ts";
import { discordChannel } from "../src/discord.ts";
import { connectTelegram } from "../src/telegram.ts";

const event: Event = { id: "tg:42:2", channel: "telegram:7", thread: "6", ts: "2", reason: "direct", text: "pick" };
const remote = { platform: "telegram" as const, owner: "7", bot: "42" };
const question = { text: "Choose", buttons: [{ label: "A", id: "once:a:0" }, { label: "B", id: "once:a:1" }] };
const inbox = { receive() {}, withdraw() {}, async drain() {} };

test("questions reject invalid options, other channels and premature clicks", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  setupMailbox(db);
  enqueue(db, event, Date.now());
  const store = choices(db);
  for (const invalid of [[], ["a"], ["a"," a "], ["a",""], ["a","b","c","d","e","f"]])
    assert.throws(() => store.queue(event, "pick", invalid));
  assert.throws(() => store.queue({ ...event, reason: "mention" }, "pick", ["A","B"]));
  store.queue(event, "pick", ["A","B"]);
  store.queue(event, "pick", ["A","B"]);
  assert.throws(() => store.queue(event, "other", ["A","B"]));
  const q: Question = JSON.parse(String(db.prepare("SELECT value FROM outbox").get()?.value));
  const key = q.buttons[0].id;
  assert.ok(Buffer.byteLength(key) < 64);
  assert.equal(store.choose(event.channel, key, "5"), undefined);
  db.exec("UPDATE outbox SET state='unknown'");
  assert.equal(store.choose("telegram:8", key, "5"), undefined);
  assert.equal(store.choose(event.channel, key.slice(0,-1)+"4", "5"), undefined);
  assert.equal(store.choose(event.channel, key, "5")?.first, true);
  assert.deepEqual(store.choose(event.channel, q.buttons[1].id, "5"), { first: false, label: "A", text: "pick" });
});

test("two different clicks and a replay after restart produce one direct turn in the original thread", async t => {
  const dir = mkdtempSync(join(tmpdir(), "choices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "bot");
  initBot(root, "work");
  const sent: Question[] = [];
  const turns: string[] = [];
  const routes: string[] = [];
  const start = () => gateway({
    directory: mailbox(root, true), demo: true, remote, profile: watchProfile(root),
    deliver: async () => {}, ask: async (_, q) => { sent.push(q); },
    open: async (_, actions) => ({
      async submit(text: string) {
        turns.push(text);
        routes.push(actions!.route!());
        if (text === "pick") actions!.ask!("Time?", ["Today", "Tomorrow"]);
        return undefined;
      },
      async close() {},
    }),
  });
  const first = start();
  try { first.receive(event); await first.drain(); } finally { await first.close(); }
  assert.equal(sent.length, 1);
  const [a,b] = sent[0].buttons;
  const second = start();
  try {
    assert.equal(second.choose!(event.channel, b.id, "9")?.first, true);
    assert.equal(second.choose!(event.channel, a.id, "9")?.label, "Tomorrow");
  } finally { await second.close(); }
  const third = start();
  try {
    assert.equal(third.choose!(event.channel, a.id, "9")?.first, false);
    await third.drain();
  } finally { await third.close(); }
  assert.equal(turns.length, 2);
  assert.deepEqual(JSON.parse(turns[1]), { question: "Time?", selected: "Tomorrow" });
  assert.equal(JSON.parse(routes[1]).thread, "6");
  assert.equal(JSON.parse(routes[1]).reason, "direct");
});

test("Slack actions require the original team and owner before updating a DM", () => {
  const request = { type: "interactive", envelope_id: "1", ack: async () => {}, body: {
    team_id: "T1", user_id: "U1", channel_id: "D1", message: { ts: "1.2" },
    type: "block_actions", actions: [{ action_id: "once:a:0" }],
  } };
  const identity = { team: "T1", owner: "U1", bot: "B1" };
  let count = 0;
  const app = { ...inbox, choose() { count++; return { first: true, text: "pick", label: "A" }; } };
  assert.equal(slackChoice(request, identity, app)?.text, "pick\n✓ A");
  assert.equal(slackChoice(request, { ...identity, owner: "U2" }, app), undefined);
  assert.equal(slackChoice(request, { ...identity, team: "T2" }, app), undefined);
  assert.equal(count, 1);
});

test("Telegram acknowledges owner clicks, removes the keyboard and rejects a foreign user", async () => {
  const abort = new AbortController();
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let polls = 0;
  const { channel } = await connectTelegram("42:test", "7", abort.signal, async (url, options) => {
    const method = String(url).split("/").at(-1)!;
    calls.push({ method, body: JSON.parse(String(options?.body)) });
    if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, id: 42, username: "bot" } });
    if (method === "getUpdates" && !polls++) return Response.json({ ok: true, result: [8,7].map(id => ({
      update_id: 10-id, callback_query: { id: String(id), from: { id }, data: "once:a:0",
        message: { chat: { type: "private", id: 7 }, from: { id: 42 }, message_id: 11 } },
    })) });
    if (method === "getUpdates") abort.abort();
    return Response.json({ ok: true, result: [] });
  });
  let count = 0;
  await channel.ask!(event, question);
  await channel.listen({ ...inbox, choose() { count++; return { label: "A", text: "Choose", first: true }; } });
  assert.equal(count, 1);
  assert.equal(calls.filter(c => c.method === "answerCallbackQuery").length, 2);
  assert.deepEqual(calls.find(c => c.method === "editMessageText")?.body.reply_markup, { inline_keyboard: [] });
  assert.match(JSON.stringify(calls[1].body), /once:a:0/);
});

test("Discord sends native buttons and responds with an update that clears them", async t => {
  const dir = mkdtempSync(join(tmpdir(), "discord-choice-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = new Client({ intents: [] });
  const calls: object[] = [];
  const channel = discordChannel(client, async (_, __, body) => { if (body) calls.push(body); }, dir,
    { ...remote, platform: "discord" }, new AbortController().signal, async () => {
      client.emit(Events.ClientReady, client as Client<true>);
    });
  await channel.start!({ ...inbox, choose: () => ({ label: "A", text: "Choose", first: true }) });
  try {
    await channel.ask!({ ...event, channel: "discord:55", thread: "" }, question);
    client.emit(Events.Raw, { t: "INTERACTION_CREATE", d: { type: 3, token: "opaque", id: "2",
      user: { id: "7" }, message: { id: "9", author: { id: "42" } }, channel_id: "55", data: { custom_id: "once:a:0" } } });
  } finally { await channel.stop!(); }
  assert.match(JSON.stringify(calls[0]), /once:a:0/);
  assert.deepEqual(calls[1], { type: 7, data: { content: "Choose\n✓ A", components: [], allowed_mentions: { parse: [] } } });
});
