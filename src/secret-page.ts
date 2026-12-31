import { randomBytes } from "node:crypto";
import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { enqueue } from "./mailbox.ts";
import type { Event } from "./channel.ts";

const random = () => randomBytes(24).toString("base64url");
type Origin = Pick<Event, "channel" | "thread" | "reason">;
type Entry = { name: string; token: string; claim: string; channel: string; thread: string; expires: number };
const valid = (name: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(name) && !/^(CON|PRN|AUX|NUL|COM\d|LPT\d)$/.test(name);

function view(name: string, nonce: string) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>本机密钥录入 · Pi Personal Agent</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:18px;background:#f1f5f2;color:#153c35;font:16px/1.65 system-ui,sans-serif}
main{width:min(100%,470px);min-width:0;background:white;padding:clamp(22px,5vw,38px);border:1px solid #d6e0dc;border-radius:20px;box-shadow:0 16px 56px #123c3210}
header{display:flex;align-items:center;gap:10px;font-weight:650;font-size:14px}
svg{width:32px;height:32px;padding:6px;color:white;background:#156553;border-radius:10px}
h1{margin:24px 0 6px;font-size:26px;line-height:1.35}p{color:#526963;margin:8px 0 24px;font-size:15px}
label{font:600 15px monospace;overflow-wrap:anywhere}
input,button{width:100%;font:inherit;border:1px solid #afc5be;border-radius:10px;padding:11px 14px;margin-top:8px}
button{background:#156553;color:white;font-weight:600;cursor:pointer;margin-top:16px;border:none}button:disabled{opacity:.6}
:focus-visible{outline:3px solid #c18623;outline-offset:3px}small,output{display:block;font-size:14px;margin-top:16px}small{color:#526963}
</style><main><header><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></svg>Pi Personal Agent</header>
<h1>保存到本机</h1><p>请核对下方名称和浏览器地址。密钥将以明文保存在本机文件中，助手只收到保存通知。</p>
<form method="post" autocomplete="off"><label for="value">${name}</label>
<input id="value" type="password" required autocomplete="new-password" maxlength="8192" spellcheck="false">
<button>保存密钥</button><small>链接签发后一小时内有效，仅可保存一次。</small></form>
<output role="status"></output></main>
<script nonce="${nonce}">
const form=document.querySelector("form"),field=document.querySelector("input"),button=document.querySelector("button"),statusBox=document.querySelector("output");
form.onsubmit=async event=>{
  event.preventDefault();
  if(button.disabled)return;
  button.disabled=true;
  try{
    const pending=fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({value:field.value}),redirect:"error"});
    field.value="";
    const response=await pending;
    if(response.status===201){form.hidden=true;statusBox.textContent="已保存，可以关闭此页面。";return}
    if(response.status===410||response.status===409){form.hidden=true;statusBox.textContent="链接已失效或文件已存在。";return}
    statusBox.textContent="未保存，请检查输入或本机目录权限。";
  }catch{statusBox.textContent="无法确认结果，请先检查保存状态。"}
  button.disabled=false;
};
</script></html>`;
}

export function secretPages(db: DatabaseSync, base: string, origin: string, now = Date.now) {
  const dir = join(base, "secrets");
  db.exec(`CREATE TABLE IF NOT EXISTS secret_links(
    name TEXT PRIMARY KEY, token TEXT UNIQUE, claim TEXT UNIQUE, channel TEXT, thread TEXT, expires INTEGER, request TEXT
  )`);
  function atomic<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function target(name: string) {
    if (!valid(name)) throw Error("密钥名称无效");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw Error("需要私有密钥目录");
    return join(dir, name + ".json");
  }
  function complete(row: Entry) {
    enqueue(db, { id: "secret:" + row.claim, channel: row.channel, thread: row.thread, ts: "",
      reason: "page", text: "Local secret saved: " + row.name + ". Never request its value in chat." }, now());
    db.prepare("DELETE FROM secret_links WHERE claim=?").run(row.claim);
  }
  const header = (claim: string) => '{"claim":"' + claim + '",\n';
  function recover() {
    atomic(() => {
      for (const item of db.prepare("SELECT * FROM secret_links").all()) {
        const row = item as Entry;
        if (!/^[\w-]{32}$/.test(row.claim)) continue;
        const path = target(row.name);
        const temp = join(dir, "." + row.claim + ".tmp");
        if (lstatSync(temp, {throwIfNoEntry:false})?.isFile()) unlinkSync(temp);
        const info = lstatSync(path, {throwIfNoEntry:false});
        if (!info?.isFile() || info.nlink !== 1) continue;
        // A crash after the atomic link but before SQLite commit only needs
        // the fixed-length claim header. Never read the value back.
        const expected = header(row.claim);
        const buffer = Buffer.alloc(expected.length);
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (readSync(fd,buffer,0,buffer.length,0) === buffer.length && buffer.toString() === expected) complete(row);
        } finally { closeSync(fd); }
      }
      db.prepare("DELETE FROM secret_links WHERE expires<=?").run(now());
    });
  }
  function create(event: Origin, name: string, request = random()) {
    if (event.reason !== "direct" || !valid(name)) throw Error("仅限主人私聊，名称请使用大写字母、数字和下划线，以字母开头");
    recover();
    return atomic(() => {
      if (lstatSync(target(name), {throwIfNoEntry:false})) throw Error("同名密钥已存在，请先在本机处理");
      const old = db.prepare("SELECT * FROM secret_links WHERE name=?").get(name);
      if (old && (old.channel !== event.channel || old.thread !== event.thread)) throw Error("该名称已有待处理链接");
      const token = old?.request === request ? String(old.token) : random();
      const expires = old?.request === request ? Number(old.expires) : now()+3600000;
      if (old?.request !== request) db.prepare("INSERT OR REPLACE INTO secret_links VALUES(?,?,?,?,?,?,?)")
        .run(name,token,random(),event.channel,event.thread,expires,request);
      return { url: origin + "/s/" + token, expires };
    });
  }
  function cancel(event: Origin, name: string) {
    if (event.reason !== "direct") throw Error("仅限主人私聊");
    recover();
    return { removed: db.prepare("DELETE FROM secret_links WHERE name=? AND channel=? AND thread=?")
      .run(name,event.channel,event.thread).changes };
  }
  const lookup = (token: string) => db.prepare("SELECT * FROM secret_links WHERE token=? AND expires>?").get(token,now()) as Entry | undefined;
  async function handle(token: string, req: IncomingMessage, res: ServerResponse) {
    function reply(code: number, text = "") { res.writeHead(code); res.end(text); }
    const nonce = random();
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox allow-forms allow-scripts allow-same-origin; script-src 'nonce-" +
      nonce + "'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("Content-Type","text/html; charset=utf-8");
    const row = lookup(token);
    if (!row) return reply(410,"链接已失效");
    if (req.method === "GET") return reply(200,view(row.name,nonce));
    if (req.method !== "POST") return reply(405);
    if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return reply(403);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length)>32768) return reply(413);
      parts.push(chunk);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(parts).toString()).value; } catch { return reply(400); }
    if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value)>8192) return reply(400);
    try {
      const code = atomic(() => {
        if (!lookup(token)) return 410;
        const path = target(row.name);
        if (lstatSync(path,{throwIfNoEntry:false})) return 409;
        const temp = join(dir, "." + row.claim + ".tmp");
        try {
          writeFileSync(temp,header(row.claim) + '"value":' + JSON.stringify(value) + '}\n',
            { mode:0o600, flag:"wx", flush:true });
          linkSync(temp,path);
        } finally {
          if (lstatSync(temp,{throwIfNoEntry:false})?.isFile()) unlinkSync(temp);
        }
        complete(row);
        return 201;
      });
      return reply(code);
    } catch { return reply(500); }
  }
  return { create, cancel, handle, recover };
}
