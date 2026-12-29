import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateway } from "../src/gateway.ts";
import { slackRecovery } from "../src/slack-recovery.ts";

const identity = { team: "T", owner: "U", bot: "B" };
const msg = (ts: string, text = "hello") => ({ ts, text, user: "U" });

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "slack-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const sent: string[] = [];
  const app = gateway({
    directory, demo: true,
    deliver: async event => { sent.push(event.id); },
  });
  t.after(() => app.close());
  return { directory, app, sent, tick: () => { now += 10000; } };
}

test("first connect skips history, paginated catch-up reuses authorization, withdrawal and live IDs", async t => {
  const { directory, app, sent, tick } = setup(t);
  let queries = 0;
  const recovery = slackRecovery(directory, identity, app, {
    async channels(type, cursor) {
      if (type !== "im") return { channels: [] };
      return cursor ? { channels: [{ id: "D" }] } : { channels: [], response_metadata: { next_cursor: "next" } };
    },
    async messages({ cursor }) {
      queries++;
      if (cursor) return { messages: [msg("102.0"), msg("101.0"), msg("50.0")] };
      return {
        messages: [msg("108.0"), { ...msg("107.0"), user: "other" }, { ...msg("106.0"), bot_id: "B" },
          msg("105.0"), msg("104.0"), msg("103.0")],
        response_metadata: { next_cursor: "older" },
      };
    },
  });
  await recovery.connected();
  assert.equal(queries, 0);
  app.withdraw("D:104.0");
  app.receive({ id: "D:105.0", channel: "D", thread: "", ts: "105.0", text: "live", reason: "direct" });
  await app.drain();
  tick();
  await recovery.connected();
  assert.equal(queries, 2);
  assert.deepEqual(sent, ["D:105.0", "D:101.0", "D:102.0", "D:103.0", "D:108.0"]);
  await recovery.close();
});

test("unreadable thread and failed pagination keep their checkpoints while other channels advance", async t => {
  const { directory, app, sent, tick } = setup(t);
  const observed: string[] = [];
  let fail = true;
  const recovery = slackRecovery(directory, identity, app, {
    async channels(type) {
      if (type === "private_channel") throw Error("missing_scope");
      return { channels: type === "im" ? [{ id: "D1" }, { id: "D2" }] : [] };
    },
    async messages({ channel, thread, oldest, cursor }) {
      observed.push([channel, thread, oldest].join("/"));
      if (thread) {
        if (fail) throw Error("not_allowed");
        return { messages: [msg(thread), msg("104.0", "<@B> reply")] };
      }
      if (channel === "D1" && !cursor) return { messages: [msg("103.0")], response_metadata: { next_cursor: "next" } };
      if (cursor && fail) throw Error("timeout");
      return { messages: channel === "D2" ? [msg("102.0")] : cursor ? [msg("101.0")] : [] };
    },
  });
  await recovery.connected();
  recovery.remember({ id: "C:99.0", channel: "C", thread: "99.0", ts: "99.0", text: "hi", reason: "mention" });
  tick();
  await recovery.connected();
  assert.deepEqual(sent, ["D2:102.0"]);
  fail = false;
  observed.length = 0;
  tick();
  await recovery.connected();
  assert.ok(observed.includes("D1//100.000000"));
  assert.ok(observed.includes("D2//110.000000"));
  assert.ok(observed.includes("C/99.0/100.000000"));
  assert.deepEqual(sent, ["D2:102.0", "D1:101.0", "D1:103.0", "C:104.0"]);
  await recovery.close();
});

test("process death after first inbox insert resumes the window without duplicate tool delivery", t => {
  const directory = mkdtempSync(join(tmpdir(), "recovery-process-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const code = `
    import { gateway } from "./src/gateway.ts";
    import { slackRecovery } from "./src/slack-recovery.ts";
    const directory = process.argv[1];
    Date.now = () => process.argv[2] === "init" ? 100000 : 110000;
    const app = gateway({ directory, demo: true, deliver: async e => console.log(e.id) });
    const source = {
      channels: async type => ({ channels: type === "im" ? [{id: "D"}] : [] }),
      messages: async () => ({ messages: ["102.0","101.0"].map(ts => ({ts, user:"U",text:ts})) }),
    };
    const recovery = slackRecovery(directory, {team:"T",owner:"U",bot:"B"}, {
      ...app, receive(e) {
        app.receive(e);
        if (process.argv[2] === "crash") process.exit(42);
      },
    }, source);
    await recovery.connected();
    await recovery.close();
    await app.drain();
    await app.close();
  `;
  const run = (mode: string) => spawnSync(process.execPath, ["--input-type=module", "-e", code, directory, mode],
    { encoding: "utf8", timeout: 10000 });
  assert.equal(run("init").status, 0);
  assert.equal(run("crash").status, 42);
  const result = run("resume");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), ["D:101.0", "D:102.0"]);
  assert.equal(run("repeat").stdout, "");
});

test("repeated connections share one recovery worker and shutdown interrupts rate-limit waits", { timeout: 3000 }, async t => {
  const { directory, app, tick } = setup(t);
  const waiting = Promise.withResolvers<void>();
  let attempts = 0;
  const recovery = slackRecovery(directory, identity, app, {
    async channels(type) {
      return { channels: type === "im" ? [{ id: "D" }] : [] };
    },
    async messages() {
      attempts++;
      waiting.resolve();
      throw { code: "slack_webapi_rate_limited_error", retryAfter: 60 };
    },
  });
  await recovery.connected();
  tick();
  const running = recovery.connected();
  await waiting.promise;
  assert.equal(recovery.connected(), running);
  await recovery.close();
  await running;
  assert.equal(attempts, 1);
});
