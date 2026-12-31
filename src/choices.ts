import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Event } from "./channel.ts";
import { enqueue } from "./mailbox.ts";

export type Question = { text: string; buttons: { id: string; label: string }[] };
export type Ask = (event: Event, question: Question) => Promise<void>;
export type Choose = (channel: string, id: string, ts: string) => { text: string; label: string; first: boolean } | undefined;

export function choices(db: DatabaseSync) {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS one_question ON outbox(id) WHERE kind GLOB 'choice:*';
    CREATE INDEX IF NOT EXISTS question_lookup ON outbox(kind) WHERE kind GLOB 'choice:*';
  `);
  function queue(event: Event, question: string, options: string[]) {
    if (event.reason !== "direct" || event.channel === "local") throw Error("仅限渠道主人私聊");
    const text = question.trim();
    const labels = options.map(s => s.trim());
    if (!text || text.length > 1000 || labels.length < 2 || labels.length > 5 ||
        labels.some(s => !s || s.length > 40 || /[\x00-\x1f]/.test(s)) || new Set(labels).size !== labels.length)
      throw Error("问题限 1000 字，请给出 2 至 5 个不重复的短选项");
    const prior = db.prepare("SELECT value FROM outbox WHERE id=? AND kind GLOB 'choice:*'").get(event.id);
    if (prior) {
      const q: Question = JSON.parse(String(prior.value));
      if (q.text === text && JSON.stringify(q.buttons.map(b => b.label)) === JSON.stringify(labels)) return;
      throw Error("本轮已提出一个问题");
    }
    const token = randomBytes(18).toString("base64url");
    const buttons = labels.map((label, i) => ({ id: "once:" + token + ":" + i, label }));
    db.prepare("INSERT INTO outbox(id,kind,value) VALUES(?,?,?)")
      .run(event.id, "choice:" + token, JSON.stringify({ text, buttons }));
  }
  const choose: Choose = (channel, id, ts) => {
    const match = /^once:([A-Za-z0-9_-]{24}):([0-4])$/.exec(id);
    if (!match || !/^\d+(?:\.\d+)?$/.test(ts)) return;
    const kind = "choice:" + match[1];
    const row = db.prepare(`SELECT o.id,o.value,i.event FROM outbox o JOIN inbox i ON o.id=i.id
      WHERE o.kind GLOB 'choice:*' AND o.kind=? AND o.state IN ('sent','unknown')`).get(kind);
    if (!row) return;
    const event: Event = JSON.parse(String(row.event));
    if (event.reason !== "direct" || event.channel !== channel || channel === "local") return;
    const q: Question = JSON.parse(String(row.value));
    const button = q.buttons[Number(match[2])];
    if (!button || button.id !== id) return;
    // All answers to one prompt use one inbox ID. SQLite picks the winner
    // even if two different buttons arrive before a reply is generated.
    const answer: Event = {
      id: kind, channel, thread: event.thread, ts, reason: "direct",
      text: JSON.stringify({ question: q.text, selected: button.label }),
    };
    const { inserted } = enqueue(db, answer, Date.now());
    const winner = inserted ? button.label :
      db.prepare("SELECT json_extract(event,'$.text') AS text FROM inbox WHERE id=?").get(kind)?.text;
    if (!winner) return;
    return { text: q.text, label: inserted ? button.label : JSON.parse(String(winner)).selected, first: !!inserted };
  };
  return { queue, choose };
}
