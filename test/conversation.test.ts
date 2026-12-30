import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { gateway, type Event } from "../src/gateway.ts";
import { mailbox } from "../src/conversation.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { replies, single } from "../src/local.ts";
import { fromSlack } from "../src/slack-message.ts";

const slack = { team: "T1", bot: "B1", owner: "U1" };
function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "principal-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "bot");
  initBot(root, "work");
  const profile = watchProfile(root);
  const directory = mailbox(root, true);
  const sent: [string, string, string][] = [];
  const options = {
    profile, directory, demo: true, slack,
    deliver: async (e: Event, _: string, text: string) => { sent.push([e.channel, e.thread, text]); },
  };
  return { root, directory, profile, sent, options };
}
function dm(ts: string, text: string) {
  return fromSlack({ team_id: slack.team, event: {
    type: "message", channel: "D1", user: slack.owner, text, ts, thread_ts: "thread",
  } }, slack)!;
}

test("one SDK transcript crosses terminal, Slack and local clients without cross-delivery", async t => {
  const { root, profile, options, sent } = setup(t);
  const ask = (id: string, text: string) => single(root, true, profile, id, text);
  assert.match(String(await ask("1", "blueprint")), /第 1 轮/);
  const app = gateway(options);
  try {
    app.receive(dm("1", "deadline"));
    app.receive(dm("1", "deadline"));
    app.receive({ ...dm("2", "group"), channel: "C1", reason: "mention" });
    app.receive({ ...dm("3", "check"), channel: "local", thread: "", id: "chat:1" });
    app.receive(dm("4", "continue"));
    await app.drain();
  } finally { await app.close(); }
  assert.deepEqual(sent.map(row => row.slice(0, 2)), [["D1", "thread"], ["C1", "thread"], ["D1", "thread"]]);
  assert.match(sent[0][2], /第 2 轮.*blueprint/);
  assert.match(sent[1][2], /第 1 轮/);
  assert.match(sent[2][2], /第 4 轮.*check/);
  const local = replies(root, true);
  assert.deepEqual(local.map(row => row.id), ["ask:1", "chat:1"]);
  assert.match(String(local[1].value), /第 3 轮.*deadline/);
  assert.match(String(await ask("1", "blueprint")), /第 1 轮/);
  await assert.rejects(ask("1", "changed"), /不同内容/);
  assert.match(String(await ask("2", "resume")), /第 5 轮.*continue/);
  assert.throws(() => gateway({ ...options, slack: { ...slack, owner: "U2" } }), /其他 Slack 身份/);
});

test("a pending remote delivery cannot move to a terminal after interruption", async t => {
  const { root, profile, directory, sent, options } = setup(t);
  const app = gateway(options);
  app.receive(dm("1", "remote"));
  await app.close();
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  db.exec("UPDATE inbox SET state='running'");
  assert.throws(() => gateway({ ...options, slack: undefined, localOnly: true }), /恢复原消息渠道/);
  db.exec("UPDATE inbox SET state='ready'; INSERT INTO outbox(id,kind,value) VALUES('D1:1','send','remote only')");
  db.close();
  await single(root, true, profile, "1", "test");
  assert.equal(replies(root, true).length, 1);
  const restarted = gateway(options);
  try { await restarted.drain(); } finally { await restarted.close(); }
  assert.deepEqual(sent, [["D1", "thread", "remote only"]]);
});

test("legacy Slack queue import preserves sent messages, withdrawals and pending events exactly once", async t => {
  const { root, options, sent } = setup(t);
  const old = gateway({ ...options, slack: undefined, directory: join(root, "slack", "T1", "B1", "U1") });
  old.receive(dm("1", "past"));
  await old.drain();
  old.withdraw("D1:2");
  old.receive(dm("3", "next"));
  await old.close();
  for (let i = 0; i < 2; i++) {
    const app = gateway(options);
    app.receive(dm("1", "past"));
    app.receive(dm("2", "deleted"));
    await app.drain();
    await app.close();
  }
  assert.equal(sent.length, 2);
});

test("an independent --chat client can use a named Slack worker without a Slack send", { timeout: 15000 }, async t => {
  const { root, options, sent } = setup(t);
  const { managed } = await import("../src/control.ts");
  const { openAgent } = await import("../src/agent.ts");
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  await managed(root, "slack", async (_, report) => {
    const app = gateway({
      ...options, demo: false, directory: mailbox(root, false),
      open: (input, actions) => openAgent({ ...input, demo: true }, actions),
    });
    try {
      app.receive(dm("1", "remote-turn"));
      await app.drain();
      report({ state: "running" });
      const timer = setInterval(() => void app.drain(), 50);
      try {
        const { stdout } = await promisify(execFile)(process.execPath, [
          "--input-type=module", "-e", `import { chat } from "./src/local.ts";
            await chat(${JSON.stringify(root)}, false, "private terminal reply", "same");`,
        ], { timeout: 10000 });
        assert.match(stdout, /第 2 轮.*remote-turn/);
        assert.equal(sent.length, 1);
        assert.deepEqual(replies(root, false).map(row => row.id), ["chat:same"]);
      } finally { clearInterval(timer); }
    } finally { await app.close(); }
  });
});

test("Telegram and Slack drain only their own pending rows and share owner context", async t => {
  const { options, sent } = setup(t);
  const remote = { platform: "telegram" as const, bot: "42", owner: "7" };
  const telegram = { ...options, slack: undefined, remote };
  const first = gateway(options);
  first.receive(dm("9", "slack-pending"));
  await first.close();
  const second = gateway(telegram);
  const event = { ...dm("8", "telegram-first"), channel: "telegram:7", thread: "", id: "tg:42:8" };
  second.receive(event);
  second.receive(event);
  await second.drain();
  second.receive({ ...event, id: "tg:42:10", text: "telegram-pending" });
  await second.close();
  assert.deepEqual(sent.map(row => row[0]), ["telegram:7"]);
  const third = gateway(options);
  await third.drain();
  await third.close();
  assert.deepEqual(sent.map(row => row[0]), ["telegram:7", "D1"]);
  assert.match(sent[1][2], /第 2 轮.*telegram-first/);
  assert.throws(() => gateway({ ...telegram, remote: { ...remote, owner: "8" } }), /其他渠道身份/);
  const last = gateway(telegram);
  await last.drain();
  await last.close();
  assert.deepEqual(sent.map(row => row[0]), ["telegram:7", "D1", "telegram:7"]);
});

test("Discord withdrawals cancel pending edits, late replays and never consume Telegram work", async t => {
  const { options, sent } = setup(t);
  const discord = { ...options, slack: undefined, remote: { platform: "discord" as const, bot: "42", owner: "7" } };
  const app = gateway(discord);
  const event = { ...dm("8", "discord-first"), channel: "discord:123", thread: "", id: "discord:message:8" };
  app.receive(event);
  app.receive({ ...event, id: event.id + ":edit:1" });
  app.withdraw(event.id);
  app.receive({ ...event, id: event.id + ":edit:2" });
  app.receive({ ...event, id: "tg:42:8", channel: "telegram:7" });
  app.receive({ ...event, id: "discord:message:9", text: "keep" });
  try { await app.drain(); } finally { await app.close(); }
  assert.deepEqual(sent.map(row => row[0]), ["discord:123"]);
  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT id FROM outbox WHERE state='sent'").all().map(row => row.id), ["discord:message:9"]);
  } finally { db.close(); }
  const next = gateway({ ...discord, remote: { ...discord.remote, platform: "telegram" } });
  try { await next.drain(); } finally { await next.close(); }
  assert.deepEqual(sent.map(row => row[0]), ["discord:123", "telegram:7"]);
});
