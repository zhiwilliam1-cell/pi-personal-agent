import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupMailbox } from "../src/mailbox.ts";
import { pagePort, pageStore } from "../src/pages.ts";
import { gateway } from "../src/gateway.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { mailbox } from "../src/conversation.ts";

const source = { channel: "telegram:7", thread: "6", reason: "direct" as const };
const input = { action: "publish", name: "周报", html: '<form><button name="plan" value="short">短版</button></form>' };
const fields = [["plan","short"],["note","ok"]];
function fixture(t: TestContext, db = new DatabaseSync(":memory:")) {
  t.after(() => db.close());
  let now = Date.now();
  setupMailbox(db);
  const store = pageStore(db, 39481, () => now);
  function publish(request?: string) {
    const page = store.manage(source, input, request);
    if (!("url" in page) || !page.url || !page.version) throw Error("no link");
    return { url: page.url, version: page.version };
  }
  async function call(url: string, body?: object, origin = "http://127.0.0.1:39481") {
    const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      headers: { host: "127.0.0.1:39481", origin, "content-type": "application/json" },
      method: body ? "POST" : "GET", url: new URL(url).pathname + (body ? "submit" : ""),
    });
    const response = { status: 0, text: "", setHeader() {}, writeHead(code: number) { this.status=code; },
      end(value: string) { this.text=value; } };
    await store.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    return response;
  }
  return { publish, call, store, db, expire() { now += 31 * 86400000; } };
}

test("page revisions reject stale submissions and replay only once", async t => {
  const { store, publish, call, db } = fixture(t);
  assert.throws(() => store.manage({ ...source, reason: "page" }, input));
  assert.throws(() => store.manage(source, { ...input, name: "../test" }));
  const first = publish("request");
  assert.deepEqual(publish("request"), first);
  const next = publish("next");
  assert.equal(first.url, next.url);
  assert.notEqual(next.version, first.version);
  const view = await call(next.url);
  assert.match(view.text, /sandbox="allow-scripts allow-forms"/);
  assert.ok(view.text.includes(next.version));
  assert.equal((await call(first.url, { version: first.version, fields })).status, 409);
  const answer = { version: next.version, fields };
  assert.equal((await call(next.url, answer, "https://example.invalid")).status, 403);
  assert.equal((await call(next.url, { ...answer, fields: [] })).status, 400);
  assert.equal((await call(next.url, { ...answer, fields: [["a","a".repeat(16500)]] })).status, 413);
  assert.equal((await call(next.url, answer)).status, 201);
  assert.equal((await call(next.url, answer)).status, 200);
  assert.match((await call(next.url)).text, /data-done="true"/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get()?.n, 1);
});

test("links are scoped, revocable and expire after inactivity", async t => {
  const { store, publish, call, expire } = fixture(t);
  assert.throws(() => pagePort("22"));
  const page = publish();
  assert.deepEqual(store.manage({ ...source, thread: "other" }, { action: "list" }), []);
  store.manage(source, { action: "revoke", name: input.name });
  assert.equal((await call(page.url)).status, 410);
  const newPage = publish();
  assert.notEqual(newPage.url, page.url);
  expire();
  assert.equal((await call(newPage.url)).status, 410);
  assert.deepEqual(store.manage(source, { action: "list" }), []);
});

test("accepted submissions resume the original conversation after restart without owner-only tools", async t => {
  const base = mkdtempSync(join(tmpdir(), "pages-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base,"bot");
  initBot(root,"test");
  const directory = mailbox(root,true);
  const seen: unknown[] = [];
  const open = () => gateway({
    demo: true, directory, profile: watchProfile(root), remote: { platform: "telegram", bot: "42", owner: "7" },
    deliver: async e => { seen.push([e.channel,e.thread]); },
    open: async (_, actions) => ({
      async submit(text: string) {
        seen.push([text.includes("short"),actions!.allowFiles!(),actions!.memorySource!()]);
        actions!.queue("send","ok");
        return undefined;
      }, async close() {},
    }),
  });
  await open().close();
  const { publish, call } = fixture(t,new DatabaseSync(join(directory,"gateway.sqlite")));
  const page = publish();
  assert.equal((await call(page.url,{ version: page.version, fields })).status,201);
  const app = open();
  try { await app.drain(); } finally { await app.close(); }
  assert.deepEqual(seen, [[true,false,undefined],["telegram:7","6"]]);
});
