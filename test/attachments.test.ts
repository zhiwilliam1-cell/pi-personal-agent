import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { contents, maxFile, type Loaded } from "../src/attachments.ts";
import { fromSlack } from "../src/slack-message.ts";
import { slackDownload } from "../src/slack-files.ts";
import { gateway } from "../src/gateway.ts";
import { catalog } from "../src/catalog.ts";
import { openAgent } from "../src/agent.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { workspace } from "../src/workspace.ts";
import { createJudge } from "../src/bot.ts";

const identity = { team: "T", owner: "U", bot: "B" };
const file = { id: "F1", name: "chart.bmp", mime: "image/bmp" };
const incoming = { channel: "D", user: "U", type: "message", ts: "1.0", subtype: "file_share",
  files: [{ id: file.id, name: file.name, mimetype: file.mime, url_private: "private-link" }] };
const event = fromSlack({ team_id: "T", event: incoming }, identity)!;

function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "attachments-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function bitmap() {
  const bytes = Buffer.alloc(54 + 2400 * 360 * 3);
  bytes.write("BM");
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeUInt32LE(2400, 18);
  bytes.writeUInt32LE(360, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  return bytes;
}

test("file-only Slack events require the owner and never retain private download links", () => {
  assert.equal(event.reason, "direct");
  assert.equal(event.files?.[0].id, "F1");
  assert.doesNotMatch(JSON.stringify(event), /private-link/);
  for (const diff of [{ user: "other" }, { files: [] }, { bot_id: "other" }, { subtype: "message_changed" }])
    assert.equal(fromSlack({ team_id: "T", event: { ...incoming, ...diff } }, identity), undefined);
});

test("Slack fetches only approved HTTPS origins, rejects redirects and enforces streamed byte limit", async () => {
  const signal = AbortSignal.timeout(5000);
  let url = "https://files.slack.com/private";
  let calls = 0;
  let response = new Response("hello");
  const fetchFile = slackDownload("test-token", async (input, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(init?.signal, signal);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
    if (String(input).includes("files.info")) return Response.json({ ok: true, file: { id: file.id, url_private: url } });
    calls++;
    return response;
  });
  assert.equal(Buffer.from(await fetchFile(file, signal)).toString(), "hello");
  response = new Response(Buffer.alloc(maxFile + 1));
  await assert.rejects(fetchFile(file, signal), /过大/);
  for (url of ["https://slack.com.invalid/x", "http://files.slack.com/x", "https://user@slack.com/x", "https://slack.com:8888/x"])
    await assert.rejects(fetchFile(file, signal), /地址/);
  assert.equal(calls, 2);
});

test("actual SDK fits large images for both judge and agent, including workspace read", async t => {
  const provider = fauxProvider();
  (catalog() as ReturnType<typeof createModels>).setProvider(provider.provider);
  const files = [{ ...file, bytes: bitmap() }];
  const requests: string[] = [];
  provider.setResponses([
    input => { requests.push(JSON.stringify(input.messages)); return fauxAssistantMessage("YES"); },
    input => {
      requests.push(JSON.stringify(input.messages));
      return fauxAssistantMessage(fauxToolCall("read", { name: file.name }), { stopReason: "toolUse" });
    },
    input => { requests.push(JSON.stringify(input.messages)); return fauxAssistantMessage("read"); },
  ]);
  const judge = createJudge(false, "check", "faux/faux-1")!;
  assert.ok(await judge("look", files));
  const directory = join(temp(t), "bot");
  initBot(directory, "image");
  const profile = watchProfile(directory)();
  writeFileSync(join(profile.workspace, file.name), files[0].bytes);
  const agent = await openAgent({ directory, demo: false, profile: {
    ...profile, model: "faux/faux-1", workspaceAccess: "read", skills: false,
  } });
  try { assert.equal(await agent.submit("look", "once", false, files), "read"); }
  finally { await agent.close(); }
  assert.match(requests[0], /1568x/);
  assert.match(requests[1], /2000x/);
  assert.equal(requests[2].match(/"type":"image"/g)?.length, 2);
  assert.match(requests[2], /image\/png|image\/jpeg/);
  const fs = workspace(profile.workspace, "write");
  assert.ok(fs.list().includes(file.name));
  symlinkSync(join(profile.workspace, file.name), join(profile.workspace, "alias.bmp"));
  assert.throws(() => fs.image("alias.bmp"));
  assert.throws(() => fs.write("new.bmp", "x"));
  assert.throws(() => workspace(profile.workspace, "off").image(file.name));
});

test("non-vision, invalid image, binary and UTF-8 fallbacks retain useful text", async () => {
  const files = [{ ...file, bytes: Buffer.from("broken") }];
  const plain = await contents("question", [...files,
    { id: "F2", name: "test.md", mime: "text/plain", bytes: Buffer.from("会议记录") },
    { id: "F3", name: "test.zip", mime: "application/zip", bytes: Buffer.from("binary marker") }]);
  assert.match(JSON.stringify(plain), /does not accept images/);
  assert.match(JSON.stringify(plain), /会议记录/);
  assert.doesNotMatch(JSON.stringify(plain), /binary marker/);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const broken = await contents("question", files, models.getModel("faux", "faux-1"));
  assert.equal(broken.filter(p => p.type === "image").length, 0);
  assert.match(JSON.stringify(broken), /left out|unavailable/);
});

test("batch keeps attachments across duplicate events, restart, replay and expiry", async t => {
  const directory = temp(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const downloads: string[] = [];
  const seen: Loaded[][] = [];
  const start = () => gateway({ directory, demo: true, deliver: async () => {},
    fetchFile: async f => { downloads.push(f.id); return Buffer.from("test"); },
    judge: async (_, files) => { seen.push(files!); return true; },
    open: async () => ({ submit: async (_, __, ___, files) => { seen.push(files!); return undefined; }, close: async () => {} }),
  });
  const first = start();
  const message = { ...event, reason: "ambient" as const };
  first.receive(message);
  first.receive(message);
  first.receive({ ...message, id: "two", files: [{ ...file, id: "F2" }, { ...file, id: "F3", size: maxFile + 1 }] });
  await first.close();
  now += 5000;
  const second = start();
  await second.drain();
  await second.close();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].map(f => f.id), ["F1", "F2", "F3"]);
  assert.match(seen[1][2].omitted!, /10 MiB/);
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  t.after(() => db.close());
  db.prepare("UPDATE inbox SET state='running' WHERE id=?").run(message.id);
  const third = start();
  await third.drain();
  assert.deepEqual(downloads, ["F1", "F2"]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments").get()?.n, 2);
  now += 31 * 86400000;
  await third.drain();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments").get()?.n, 0);
  await third.close();
});

test("withdrawal during download drops bytes and suppresses submission", async t => {
  const directory = temp(t);
  const wait = Promise.withResolvers<Buffer>();
  let submitted = false;
  const app = gateway({ directory, demo: true, deliver: async () => {}, fetchFile: () => wait.promise,
    open: async () => ({ submit: async () => { submitted = true; return undefined; }, close: async () => {} }),
  });
  app.receive(event);
  const draining = app.drain();
  app.withdraw(event.id);
  wait.resolve(Buffer.from("gone"));
  await draining;
  await app.close();
  assert.equal(submitted, false);
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  try { assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments").get()?.n, 0); } finally { db.close(); }
});

test("Slack recovery fetches file-only messages, deduplicates live events and preserves text on download failure", async t => {
  const { slackRecovery } = await import("../src/slack-recovery.ts");
  const directory = temp(t);
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const seen: string[] = [];
  const app = gateway({ directory, demo: true, deliver: async () => {},
    fetchFile: async f => {
      if (f.id === "F2") throw Error("private token");
      return Buffer.from("available");
    },
    open: async () => ({ async submit(text, _, __, files) {
      seen.push(text + " " + (files?.[0].omitted ?? Buffer.from(files![0].bytes!).toString()));
      return undefined;
    }, async close() {} }),
  });
  const recovery = slackRecovery(directory, identity, app, {
    async channels(type) { return { channels: type === "im" ? [{ id: "D" }] : [] }; },
    async messages() { return { messages: [
      { ...incoming, ts: "101.0" },
      { ...incoming, ts: "102.0", text: "question", files: [{ id: "F2" }] },
    ] }; },
  });
  try {
    await recovery.connected();
    now += 5000;
    await recovery.connected();
    app.receive({ ...event, ts: "101.0", id: "D:101.0" });
    await app.drain();
    assert.deepEqual(seen, ["[附件] available", "question download unavailable"]);
  } finally { await recovery.close(); await app.close(); }
});

test("cached attachment lookup is restricted to the original private thread and ends on deletion", async t => {
  const directory = temp(t);
  const found: boolean[] = [];
  const app = gateway({ directory, demo: true, deliver: async () => {}, fetchFile: async () => Buffer.from("cached"),
    open: async (_, actions) => ({
      async submit() {
        try { found.push(Buffer.from(actions!.attachment!("F1").bytes!).toString() === "cached"); }
        catch { found.push(false); }
        return undefined;
      }, async close() {},
    }),
  });
  try {
    app.receive(event);
    app.receive({ ...event, files: undefined, id: "later" });
    app.receive({ ...event, files: undefined, id: "other", thread: "new" });
    app.receive({ ...event, files: undefined, id: "group", reason: "mention" });
    await app.drain();
    app.withdraw(event.id);
    app.receive({ ...event, files: undefined, id: "after-delete" });
    await app.drain();
    assert.deepEqual(found, [true, true, false, false, false]);
  } finally { await app.close(); }
});
