import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "./slack-message.ts";

export function mailbox(directory: string, demo: boolean) {
  return join(directory, demo ? "terminal-demo" : "terminal");
}

// Called under the per-assistant process lease. Keep the original Slack database
// intact and import its queue only once, including tombstones and delivery states.
export function bindSlack(db: DatabaseSync, base: string, identity: Identity) {
  const { team, bot, owner } = identity;
  if (![team, bot, owner].every(id => /^[A-Z0-9]+$/.test(id))) throw Error("Slack 身份无效");
  db.exec("CREATE TABLE IF NOT EXISTS slack_binding(id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL)");
  const key = JSON.stringify([team, bot, owner]);
  const previous = db.prepare("SELECT identity FROM slack_binding WHERE id=1").get();
  if (previous) {
    if (previous.identity !== key) throw Error("该助手已绑定其他 Slack 身份，请使用独立的助手编号");
    return;
  }
  const file = join(base, "slack", team, bot, owner, "gateway.sqlite");
  const migrate = existsSync(file);
  if (migrate) db.prepare("ATTACH DATABASE ? AS legacy").run(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (migrate) {
      db.exec(`
        INSERT INTO inbox(id,scope,event,due,batch,state)
          SELECT id,scope,event,due,batch,state FROM legacy.inbox ORDER BY rowid;
        INSERT INTO outbox(id,kind,value,state)
          SELECT id,kind,value,state FROM legacy.outbox ORDER BY rowid;
        INSERT OR IGNORE INTO patrol_clock SELECT * FROM legacy.patrol_clock;
      `);
    }
    db.prepare("INSERT INTO slack_binding VALUES(1,?)").run(key);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    if (migrate) db.exec("DETACH DATABASE legacy");
  }
}

// A channel may share the main private conversation only with its original account.
export type Remote = { platform: "telegram" | "discord"; bot: string; owner: string };

export function bindRemote(db: DatabaseSync, remote: Remote) {
  if (![remote.bot, remote.owner].every(id => /^[1-9]\d{0,19}$/.test(id))) throw Error("渠道身份无效");
  db.exec("CREATE TABLE IF NOT EXISTS channel_accounts(platform TEXT PRIMARY KEY, bot TEXT, owner TEXT)");
  db.prepare("INSERT OR IGNORE INTO channel_accounts VALUES(?,?,?)").run(remote.platform, remote.bot, remote.owner);
  const row = db.prepare("SELECT bot,owner FROM channel_accounts WHERE platform=?").get(remote.platform);
  if (row?.bot !== remote.bot || row.owner !== remote.owner) throw Error("该助手已绑定其他渠道身份，请使用独立的助手编号");
}
