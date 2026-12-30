import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { initBot, watchProfile } from "../src/profile.ts";
import { gateway } from "../src/gateway.ts";
import { mailbox } from "../src/conversation.ts";
import { discordUpload } from "../src/discord-message.ts";
import { slackUpload } from "../src/slack.ts";
import { connectTelegram } from "../src/telegram.ts";
import { uploads } from "../src/uploads.ts";
import type { Event, Upload } from "../src/channel.ts";

const remote = { platform: "telegram" as const, owner: "7", bot: "42" };
const dm: Event = { id: "tg:42:8", text: "send", reason: "direct", channel: "telegram:7", thread: "3", ts: "8" };
const name = "报价 2026.pdf";
const file: Upload = { name, bytes: Uint8Array.of(0, 1, 255) };

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "outgoing-"));
  const root = join(base, "bot");
  initBot(root, "work");
  const path = join(root, "bot.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  const grant = (workspaceAccess: string) => writeFileSync(path, JSON.stringify({ ...config, workspaceAccess }));
  grant("read");
  const profile = watchProfile(root);
  const directory = mailbox(root, true);
  const workspace = profile().workspace;
  const original = join(workspace, name);
  writeFileSync(original, file.bytes);
  const received: Upload[] = [];
  const options = { demo: true, profile, remote, directory, deliver: async () => {},
    uploadFile: async (event: Event, data: Upload) => { assert.equal(event.channel, dm.channel); received.push(data); } };
  const app = gateway(options);
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  t.after(async () => { await app.close(); db.close(); rmSync(base, { recursive: true, force: true }); });
  return { db, options, app, original, workspace, grant, received };
}

test("only private remote turns may queue bounded workspace files, once per name", async t => {
  const { db, options, app, original, workspace, received } = fixture(t);
  const out = uploads(db, options.profile, options.uploadFile);
  for (const reason of ["mention", "ambient", "task", "patrol", "command"] as const)
    assert.throws(() => out.queue({ ...dm, reason }, name));
  assert.throws(() => out.queue({ ...dm, channel: "local" }, name));
  const secret = join(workspace, "..", "bot.json");
  symlinkSync(secret, join(workspace, "link.pdf"));
  linkSync(secret, join(workspace, "hard.pdf"));
  writeFileSync(join(workspace, "empty.txt"), "");
  writeFileSync(join(workspace, "AGENTS.md"), "private");
  writeFileSync(join(workspace, "big.zip"), "x");
  truncateSync(join(workspace, "big.zip"), 10485761);
  for (const bad of ["../bot.json", original, "C:\\temp\\work.pdf", "link.pdf", "hard.pdf", "empty.txt", "big.zip", "AGENTS.md"])
    assert.throws(() => out.queue(dm, bad));
  for (let i = 1; i <= 5; i++) writeFileSync(join(workspace, i + ".txt"), "hi");
  for (let i = 1; i <= 4; i++) out.queue(dm, i + ".txt");
  out.queue(dm, "1.txt");
  assert.throws(() => out.queue(dm, "5.txt"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 4);
  assert.deepEqual(received, []);
  await app.close();
});

test("gateway resumes a ready turn with the original snapshot and drops payload after delivery", async t => {
  const { db, options, app, original, received } = fixture(t);
  app.receive(dm);
  const out = uploads(db, options.profile, options.uploadFile);
  out.queue(dm, name);
  writeFileSync(original, "changed");
  out.queue(dm, name);
  db.prepare("UPDATE inbox SET state='ready' WHERE id=?").run(dm.id);
  await app.close();
  for (let i = 0; i < 2; i++) {
    const next = gateway(options);
    try { await next.drain(); } finally { await next.close(); }
  }
  assert.deepEqual(received, [file]);
  assert.equal(db.prepare("SELECT state FROM outbox WHERE value IS NULL").get()?.state, "sent");
});

test("revocation between queue and delivery cancels without uploading", async t => {
  const { db, options, app, grant, received } = fixture(t);
  app.receive(dm);
  const out = uploads(db, options.profile, options.uploadFile);
  out.queue(dm, name);
  grant("off");
  db.exec("UPDATE inbox SET state='ready'");
  await app.drain();
  assert.deepEqual(received, []);
  assert.equal(db.prepare("SELECT state FROM outbox WHERE value IS NULL").get()?.state, "cancelled");
  assert.throws(() => out.queue({ ...dm, id: "next" }, name));
});

test("ambiguous sends are marked before I/O and never retried after restart", async t => {
  const { db, options, app } = fixture(t);
  await app.close();
  let attempts = 0;
  let during: unknown;
  const config = {
    ...options,
    open: async (_: unknown, actions?: import("../src/tools.ts").Actions) => ({
      async submit() { actions!.sendFile!(name); actions!.sendFile!(name); return undefined; },
      async close() {},
    }),
    uploadFile: async () => {
      attempts++;
      during = db.prepare("SELECT state FROM outbox WHERE value IS NULL").get()?.state;
      throw Error("timeout");
    },
  };
  for (let i = 0; i < 2; i++) {
    const next = gateway(config);
    try { next.receive(dm); await next.drain(); } finally { await next.close(); }
  }
  assert.equal(during, "unknown");
  assert.equal(attempts, 1);
  assert.equal(db.prepare("SELECT state FROM outbox").get()?.state, "unknown");
});

test("Slack uploads to the original thread and Discord uses unique nonces per file", async () => {
  const calls: unknown[] = [];
  const slack = slackUpload(async args => { calls.push(args); return { ok: true }; });
  await slack({ ...dm, channel: "D123" }, file);
  assert.deepEqual(calls, [{ channel_id: "D123", thread_ts: "3", filename: name, file: Buffer.from(file.bytes) }]);
  await assert.rejects(slack({ ...dm, channel: "C123" }, file));
  const nonces = new Set<string>();
  const discord = discordUpload(async (method, path, body, payload) => {
    assert.equal(method, "POST");
    assert.equal(path, "/channels/33/messages");
    assert.deepEqual(payload?.bytes, file.bytes);
    const data = body as { enforce_nonce: boolean; nonce: string; attachments: unknown[] };
    assert.deepEqual(data.attachments, [{ id: 0, filename: payload?.name }]);
    assert.ok(data.enforce_nonce);
    nonces.add(data.nonce);
  });
  const dest = { ...dm, channel: "discord:33", thread: "" };
  await discord(dest, file);
  await discord(dest, file);
  await discord(dest, { ...file, name: "other.pdf" });
  assert.equal(nonces.size, 2);
  await assert.rejects(discord({ ...dest, reason: "mention" }, file));
});

test("Telegram uploads raw multipart documents with a topic and reply, never to another chat", async () => {
  const { channel } = await connectTelegram("42:test", "7", new AbortController().signal, async (url, init) => {
    if (String(url).endsWith("/getMe")) return Response.json({ ok: true, result: { id: 42, username: "testbot", is_bot: true } });
    assert.ok(String(url).endsWith("/sendDocument"));
    assert.equal(init?.redirect, "error");
    assert.ok(init?.body instanceof FormData);
    const form = init.body;
    assert.equal(form.get("chat_id"), "7");
    assert.equal(form.get("message_thread_id"), "3");
    assert.deepEqual(JSON.parse(String(form.get("reply_parameters"))), { message_id: 8 });
    const document = form.get("document");
    assert.ok(document instanceof File);
    assert.equal(document.name, name);
    assert.deepEqual(new Uint8Array(await document.arrayBuffer()), file.bytes);
    return Response.json({ ok: true, result: { message_id: 9 } });
  });
  await channel.uploadFile!(dm, file);
  await assert.rejects(channel.uploadFile!({ ...dm, channel: "telegram:8" }, file));
});
