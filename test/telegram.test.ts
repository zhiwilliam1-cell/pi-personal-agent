import { test } from "node:test";
import assert from "node:assert/strict";
import { connectTelegram } from "../src/telegram.ts";
import { fromTelegram, richText, type Update } from "../src/telegram-message.ts";
import type { Event, Inbox } from "../src/channel.ts";

const account = { platform: "telegram" as const, username: "sample_bot", bot: "42", owner: "7" };
const dm = { message_id: 4, chat: { type: "private", id: 7 }, from: { id: 7 }, text: "test" };
const group = { ...dm, chat: { type: "supergroup", id: -300, is_forum: true } };
const update = { update_id: 11, message: dm };
const message = fromTelegram(update, account)!;
const topic = fromTelegram({ update_id: 12, message: { ...group, message_thread_id: 8, text: "@Sample_bot help" } }, account)!;
const ok = (result: unknown) => Response.json({ ok: true, result });
const reject = (error_code: number) => Response.json({ ok: false, error_code, parameters: { retry_after: 9 } }, { status: error_code });
const token = "42:test-secret";
const inbox: Inbox = { receive() {}, withdraw() {}, async drain() {} };

async function fake(handler: (method: string, body: Record<string, unknown>) => Response,
  stop = new AbortController(), wait?: (ms: number) => Promise<void>) {
  const { channel } = await connectTelegram(token, account.owner, stop.signal, async (url, options) => {
    assert.equal(options?.redirect, "error");
    const method = String(url).split("/").at(-1)!;
    if (method === "getMe") return ok({ is_bot: true, id: 42, username: "sample_bot" });
    return handler(method, JSON.parse(String(options?.body ?? "{}")));
  }, wait);
  return channel;
}

test("Telegram owner, group mentions, forum topics, migration and reactions", () => {
  const parse = (m: Update["message"]) => fromTelegram({ update_id: 19, message: m }, account);
  assert.equal(message.reason, "direct");
  assert.equal(parse({ ...dm, from: { id: 8 } }), undefined);
  assert.equal(parse({ ...dm, chat: { type: "private", id: 8 } }), undefined);
  assert.equal(parse({ ...group, from: { id: 8 }, text: "@sample_bot" }), undefined);
  assert.equal(parse({ ...group, text: "@sample_bot2" })?.reason, "ambient");
  assert.equal(parse({ ...group, reply_to_message: { from: { id: 42 } } })?.reason, "mention");
  assert.equal(topic.reason, "mention");
  assert.equal(topic.thread, "8");
  assert.equal(parse({ ...group, forum_topic_created: { name: "test" } })?.thread, "4");
  assert.equal(parse({ ...group, migrate_to_chat_id: -301 })?.reason, "activity");
  const reaction = { chat: group.chat, user: dm.from, message_id: 4, new_reaction: [{ emoji: "👀" }] };
  assert.equal(fromTelegram({ update_id: 15, message_reaction: reaction }, account)?.reason, "ambient");
  assert.equal(parse({ ...dm, photo: [{ file_id: "small" }, { file_id: "big" }] })?.files?.[0].id, "big");
});

test("poll offset follows storage, transport errors and rate limits preserve position", async () => {
  const stop = new AbortController();
  const steps: unknown[] = [];
  let i = 0;
  const channel = await fake((method, body) => {
    steps.push([method, body.offset]);
    if (++i === 1) return ok([update]);
    if (i === 2) return reject(429);
    if (i === 3) throw Error(token);
    stop.abort();
    return ok([]);
  }, stop, async ms => { steps.push(ms); });
  await channel.listen({ ...inbox, receive(event) { steps.push(event.id); } });
  assert.deepEqual(steps, [["getUpdates", undefined], message.id, ["getUpdates", 12], 9000,
    ["getUpdates", 12], 2000, ["getUpdates", 12]]);
  let polls = 0;
  const bad = await fake(() => { polls++; return ok([update]); });
  await assert.rejects(bad.listen({ ...inbox, receive() { throw Error("disk full"); } }), /disk full/);
  assert.equal(polls, 1);
});

test("rich replies stay in topic, fallback never truncates and an ambiguous send never retries", async () => {
  const sent: Record<string, unknown>[] = [];
  const channel = await fake((method, body) => {
    sent.push({ method, ...body });
    return method === "sendRichMessage" ? reject(400) : ok(true);
  });
  const long = "a\nb" + "👋".repeat(5000);
  await channel.deliver(topic, "send", long);
  assert.equal(sent.length, 3);
  assert.equal(sent.slice(1).map(row => row.text).join(""), long);
  for (const row of sent) {
    assert.equal(row.message_thread_id, 8);
    assert.deepEqual(row.reply_parameters, { message_id: 4, allow_sending_without_reply: true });
  }
  assert.equal(richText("a\nb\n\n~~~\nx\ny\n~~~"), "a  \nb\n\n~~~\nx\ny\n~~~");
  await channel.deliver({ ...topic, thread: "" }, "send", "test");
  assert.deepEqual(sent[3].reply_parameters, { message_id: 4 });
  await channel.deliver(topic, "react", "eyes");
  assert.deepEqual(sent.at(-1)?.reaction, [{ type: "emoji", emoji: "👀" }]);
  await assert.rejects(channel.deliver(message, "send", "a".repeat(32769)));
  await assert.rejects(channel.deliver({ ...message, channel: "D11" }, "send", "hi"));
  let calls = 0;
  const timeout = await fake(() => { calls++; throw Error(token); });
  await assert.rejects(timeout.deliver(message, "send", "hi"), e => !String(e).includes(token));
  assert.equal(calls, 1);
});

test("Telegram documents use transient file paths with size and traversal checks", async () => {
  const event: Event = fromTelegram({ update_id: 16, message: { ...dm, text: "", document: {
    file_id: "opaque", file_name: "info.md", mime_type: "text/markdown",
  } } }, account)!;
  const file = event.files![0];
  assert.equal(file.name, "info.md");
  assert.ok(!JSON.stringify(event).includes(token));
  let path = "documents/file.md";
  const channel = await fake(method => method === "getFile" ? ok({ file_path: path }) : new Response("hi"));
  const abort = new AbortController();
  assert.equal(Buffer.from(await channel.fetchFile!(file, abort.signal)).toString(), "hi");
  path = "../secret";
  await assert.rejects(channel.fetchFile!(file, abort.signal));
  const large = await fake(() => ok({ file_path: "image", file_size: 20000000 }));
  await assert.rejects(large.fetchFile!(file, abort.signal));
});
