import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { gateway } from "../src/gateway.ts";
import { activity, handleActivity, recentActivity } from "../src/slack-activity.ts";

const identity = { team: "T", owner: "U", bot: "B" };
const request = {
  type: "slash_commands", envelope_id: "env1", accepts_response_payload: true,
  body: { team_id: "T", user_id: "U", channel_id: "C", command: "/pi", text: "ask my private question",
    trigger_id: "secret-trigger", response_url: "secret-url", token: "secret-token" },
  async ack() {},
};

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "slack-events-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const directory = join(base, "slack", "T", "B", "U");
  const sent: string[] = [];
  const open = () => gateway({
    directory, demo: true, deliver: async e => { sent.push(e.channel); },
  });
  return { base, directory, sent, open };
}

test("authorized slash command persists before ack, delivers privately, and deduplicates after restart", async t => {
  const { base, directory, sent, open } = setup(t);
  const app = open();
  await handleActivity({ ...request, async ack(response) {
    assert.equal(response?.response_type, "ephemeral");
    assert.equal(recentActivity(base)[0].state, "pending");
    assert.deepEqual(sent, []);
  } }, identity, app);
  await app.close();
  const next = open();
  await handleActivity({ ...request, envelope_id: "env2" }, identity, next);
  await next.close();
  assert.deepEqual(sent, ["U"]);
  const rows = recentActivity(base);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "done");
  assert.doesNotMatch(JSON.stringify(rows), /private|secret/);
  const db = new DatabaseSync(join(directory, "gateway.sqlite"), { readOnly: true });
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM inbox").all()), /secret/);
  db.close();
});

test("buttons, shortcuts, form submissions and help are recorded without model activity", async t => {
  const { base, sent, open } = setup(t);
  const app = open();
  for (const type of ["block_actions", "shortcut", "view_submission"]) {
    const body = {
      type, team: { id: "T" }, user: { id: "U" }, channel: { id: "C" },
      actions: [{ action_id: "select", value: "secret-value", action_ts: "21.0" }],
      container: { message_ts: "10.0" }, state: { values: "secret-form" },
    };
    await handleActivity({ ...request, type: "interactive", body }, identity, app);
  }
  await handleActivity({ ...request, body: { ...request.body, text: "help" } }, identity, app);
  await app.drain();
  await app.close();
  const rows = recentActivity(base);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.state === "recorded"));
  assert.equal(rows.find(row => row.label === "block_actions").message, "10.0");
  assert.doesNotMatch(JSON.stringify(rows), /secret/);
  assert.deepEqual(sent, []);
});

test("reject unrelated accounts and never acknowledge a failed durable write", async () => {
  for (const wrong of [{ team_id: "other" }, { user_id: "someone" }]) {
    assert.equal(activity({ ...request, body: { ...request.body, ...wrong } }, identity), undefined);
  }
  let ack = false;
  await assert.rejects(handleActivity({ ...request, async ack() { ack = true; } }, identity, {
    receive() { throw Error("disk full"); }, withdraw() {}, async drain() {},
  }), /disk full/);
  assert.equal(ack, false);
});
