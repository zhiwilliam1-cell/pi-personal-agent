import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { maxFile } from "./attachments.ts";
import { enqueue } from "./mailbox.ts";
import { mailbox } from "./conversation.ts";
import { inspectBot } from "./control.ts";
import { chatView } from "./chat-view.ts";

const token = () => randomBytes(24).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const day = 86400000;

export function browserChat(db: DatabaseSync, origin: string, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS browser_links(
    id TEXT PRIMARY KEY, digest TEXT UNIQUE, origin TEXT, session TEXT, expires INTEGER
  );
  CREATE TABLE IF NOT EXISTS browser_server(id INTEGER PRIMARY KEY CHECK(id=1),pid INTEGER,origin TEXT);
  CREATE TABLE IF NOT EXISTS browser_requests(id TEXT PRIMARY KEY, fingerprint TEXT)`);
  const cleanup = () => db.prepare("DELETE FROM browser_links WHERE expires<=?").run(now());
  function issue() {
    cleanup();
    const key = token(), id = randomUUID(), expires = now()+3600000;
    db.prepare("INSERT INTO browser_links VALUES(?,?,?,NULL,?)").run(id,hash(key),origin,expires);
    return { id, url: origin + "/chat/" + key + "/", expires };
  }
  function list() {
    cleanup();
    return db.prepare("SELECT id,origin,session IS NOT NULL AS started,expires FROM browser_links ORDER BY expires").all();
  }
  function revoke(id: string) {
    return { removed: db.prepare("DELETE FROM browser_links WHERE id=?").run(id).changes };
  }
  function history() {
    const messages = db.prepare(`SELECT i.id,i.state,i.due,
      CASE WHEN json_extract(i.event,'$.reason')='direct' THEN json_extract(i.event,'$.text') END AS text,
      json_extract(i.event,'$.files') AS files,
      (SELECT value FROM outbox WHERE id=i.id AND kind='send' AND state IN ('sent','unknown')) AS answer,
      (SELECT value FROM outbox WHERE id=i.id AND kind='react' AND state='sent') AS reaction
      FROM inbox i WHERE json_extract(i.event,'$.channel')='local' AND i.state IN ('pending','running','ready','done','failed')
      AND (json_extract(i.event,'$.reason')='direct' OR EXISTS(SELECT 1 FROM outbox WHERE id=i.id AND kind='send' AND state='sent'))
      ORDER BY i.rowid DESC LIMIT 80`).all().reverse();
    const helpers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get()
      ? db.prepare("SELECT count(*) AS n FROM jobs WHERE state IN ('running','queued')").get()?.n : 0;
    return { messages, helpers };
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    function reply(code: number, body: unknown = {}) {
      res.setHeader("Content-Type","application/json");
      res.writeHead(code); res.end(JSON.stringify(body));
    }
    const route = /^\/chat\/([\w-]{32})\/(start|messages|done)?$/.exec(req.url ?? "");
    if (!route || req.headers.host !== new URL(origin).host) return reply(404);
    const digest = hash(route[1]);
    const browserKey = /(?:^|; *)pi_chat=([\w-]{32})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
    const session = hash(browserKey);
    const lookup = () => db.prepare("SELECT id,session FROM browser_links WHERE digest=? AND origin=? AND expires>?")
      .get(digest,origin,now());
    const link = lookup();
    if (!link) return reply(410);
    const action = route[2];
    if (link.session && session !== link.session) return reply(403);
    if (!action && req.method === "GET") {
      const nonce = token();
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+nonce+
        "'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      res.writeHead(200); res.end(chatView(nonce,!!link.session)); return;
    }
    if (req.headers["x-pi-chat"] !== "1") return reply(403);
    if (req.method === "GET" && action === "messages" && session === link.session) return reply(200,history());
    if (req.method !== "POST" || req.headers.origin !== origin) return reply(403);
    if (action === "start") {
      if (link.session) return reply(200);
      const cookie = token();
      const bound = db.prepare("UPDATE browser_links SET session=?,expires=? WHERE id=? AND session IS NULL AND expires>?")
        .run(hash(cookie),now()+day,link.id,now());
      if (!bound.changes) return reply(403);
      res.setHeader("Set-Cookie","pi_chat="+cookie+"; Path=/chat/"+route[1]+"/; HttpOnly; SameSite=Strict; Max-Age=86400");
      return reply(200);
    }
    if (link.session !== session) return reply(403);
    if (action === "done") { revoke(String(link.id)); return reply(200); }
    const type = req.headers["content-type"];
    if (action !== "messages" || !type?.startsWith("multipart/form-data;")) return reply(400);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      if ((total += chunk.length)>maxFile+65536) return reply(413);
      chunks.push(chunk);
    }
    let form: FormData;
    try {
      form = await new Response(Buffer.concat(chunks),{headers:{"Content-Type":type}}).formData();
    } catch { return reply(400); }
    const text = form.get("text"), key = form.get("id"), file = form.get("file");
    if (typeof text !== "string" || text.length>16000 || typeof key !== "string" || !/^[\w-]{1,64}$/.test(key) ||
        (!text.trim() && !file) || form.getAll("file").length>1) return reply(400);
    if (file !== null && (!(file instanceof File) || !file.size || file.size>maxFile || !file.name ||
        file.name.length>240 || /[\\/\x00-\x1f]/.test(file.name))) return reply(400);
    const bytes = file ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0);
    const fingerprint = createHash("sha256").update(JSON.stringify([text,file?.name,file?.type])).update(bytes).digest("hex");
    const id = "browser:"+link.id+":"+key;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (lookup()?.session !== session) { db.exec("ROLLBACK"); return reply(410); }
      const old = db.prepare("SELECT fingerprint FROM browser_requests WHERE id=?").get(id);
      if (old && old.fingerprint !== fingerprint) { db.exec("ROLLBACK"); return reply(409); }
      if (!old) {
        const files = file ? [{id:randomUUID(),name:file.name,mime:file.type || "application/octet-stream",size:file.size}] : undefined;
        const result = enqueue(db,{ id, channel:"local", thread:"", ts:id, reason:"direct", text:text.trim() || "[附件]", files },now());
        if (!result.inserted) throw Error("重复请求");
        if (files) db.prepare("INSERT INTO attachments(message,file,saved,bytes) VALUES(?,?,?,?)").run(id,files[0].id,now(),bytes);
        db.prepare("INSERT INTO browser_requests VALUES(?,?)").run(id,fingerprint);
      }
      db.prepare("UPDATE browser_links SET expires=? WHERE id=?").run(now()+day,link.id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    res.setHeader("Set-Cookie","pi_chat="+browserKey+
      "; Path=/chat/"+route[1]+"/; HttpOnly; SameSite=Strict; Max-Age=86400");
    return reply(200,{id});
  }
  return { handle, issue, list, revoke, cleanup,
    start() { db.prepare("INSERT OR REPLACE INTO browser_server VALUES(1,?,?)").run(process.pid,origin); },
    stop() { db.prepare("DELETE FROM browser_server WHERE pid=?").run(process.pid); },
  };
}

export function browserCommand(directory: string,demo: boolean,flags: {browser?: boolean; links?: boolean; unlink?: string}) {
  const path = join(mailbox(directory,demo),"gateway.sqlite");
  if (!existsSync(path)) throw Error("请设置 PI_PAGE_PORT 并启动相同助手的常驻服务");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const server = db.prepare("SELECT 1 FROM sqlite_master WHERE name='browser_server'").get()
      && db.prepare("SELECT pid,origin FROM browser_server").get();
    if (!server && !flags.links && !flags.unlink) throw Error("请设置 PI_PAGE_PORT 并启动相同助手的常驻服务");
    const chat = browserChat(db,String(server?.origin));
    if (flags.links) return console.log(JSON.stringify(chat.list(),null,2));
    if (flags.unlink) return console.log(JSON.stringify(chat.revoke(flags.unlink)));
    const status = inspectBot(directory);
    if (status.state !== "running" || status.pid !== server?.pid ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(String(server?.origin))) throw Error("网页服务未运行");
    const link = chat.issue();
    console.log(link.url);
    if (flags.browser) {
      const [app,...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32"
        ? ["rundll32","url.dll,FileProtocolHandler"] : ["xdg-open"];
      const child = spawn(app,[...args,link.url],{stdio:"ignore",detached:true});
      child.once("error",()=>console.error("请手动打开上方链接"));
      child.unref();
    }
  } finally { db.close(); }
}
