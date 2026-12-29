import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectBot, managed } from "../src/control.ts";
import { botDirectory, initBot } from "../src/profile.ts";
import { runChannel } from "../src/runtime.ts";
import { supervise, type Phase } from "../src/supervisor.ts";

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "startup-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const directory = botDirectory(base, "work");
  initBot(directory, "work");
  return directory;
}

test("startup cleanup precedes retry and running status drops the previous failure", async t => {
  const directory = setup(t);
  const lifecycle: string[] = [];
  let attempts = 0;
  await managed(directory, "slack", (signal, report) => supervise(async (_, ready) => {
    await runChannel({
      async start() {
        lifecycle.push("start");
        if (++attempts === 1) throw { code: "slack_webapi_request_error", message: "secret" };
      },
      async listen() {
        lifecycle.push("listen");
        const status = inspectBot(directory);
        assert.equal(status.state, "running");
        assert.ok(!("retryAt" in status));
        assert.ok(!("reason" in status));
      },
      async deliver() {},
      async stop() { lifecycle.push("stop"); },
    }, { demo: true, directory, ready });
  }, signal, report, async ms => {
    lifecycle.push("wait");
    assert.equal(ms, 60000);
    const status = inspectBot(directory);
    assert.equal(status.state, "retrying");
    assert.doesNotMatch(JSON.stringify(status), /secret/);
  }));
  assert.deepEqual(lifecycle, ["start", "stop", "wait", "start", "listen", "stop"]);
  assert.equal(inspectBot(directory).state, "stopped");
});

test("stop command interrupts an actual retry timer", { timeout: 3000 }, async t => {
  const directory = setup(t);
  let count = 0;
  await managed(directory, "slack", (signal, report) => supervise(async () => {
    count++;
    throw { code: "slack_webapi_http_error", statusCode: 503 };
  }, signal, phase => {
    report(phase);
    if (phase.state === "retrying") assert.equal(inspectBot(directory, true).state, "stopping");
  }));
  assert.equal(count, 1);
  assert.equal(inspectBot(directory).state, "stopped");
});

test("honor rate limit and do not restart on bad tokens, invalid settings or post-start failures", async () => {
  const controller = new AbortController();
  const phases: Phase[] = [];
  await supervise(async () => {
    throw { code: "slack_webapi_rate_limited_error", retryAfter: 100 };
  }, controller.signal, state => phases.push(state), async ms => {
    assert.equal(ms, 100000);
    controller.abort();
  });
  assert.deepEqual(phases.map(p => p.state), ["starting", "retrying"]);
  for (const error of [new Error("bad config"), { code: "slack_webapi_platform_error" },
    { code: "slack_webapi_http_error", statusCode: 401 }]) {
    await assert.rejects(supervise(async () => { throw error; }, new AbortController().signal,
      () => {}, async () => assert.fail("unexpected retry")), cause => cause === error);
  }
  const failure = { code: "slack_webapi_request_error" };
  await assert.rejects(supervise(async (_, ready) => { ready(); throw failure; },
    new AbortController().signal, () => {}, async () => assert.fail("unexpected retry")), cause => cause === failure);
});
