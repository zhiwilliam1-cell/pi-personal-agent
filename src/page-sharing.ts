import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export type Sharing = { port: number; address: string };
export function sharingConfig(localPort: number, value = process.env.PI_PAGE_PUBLIC_URL, proxy = process.env.PI_PAGE_PROXY_PORT): Sharing | undefined {
  if (!value) return;
  const port = Number(proxy ?? localPort + 1);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === localPort)
    throw Error("PI_PAGE_PROXY_PORT 需要独立端口");
  if (value === "quick") return { port, address: value };
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw Error("PI_PAGE_PUBLIC_URL 需要 HTTPS 站点根地址或 quick");
  return { port, address: url.origin };
}

export function quickTunnel(port: number, executable = process.env.PI_CLOUDFLARED || "cloudflared") {
  let current: ReturnType<typeof spawn> | undefined;
  let pending: Promise<string> | undefined;
  let address = "";
  function open(): Promise<string> {
    if (pending) return pending;
    const child = spawn(executable, ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:" + port],
      { stdio: ["ignore","pipe","pipe"], windowsHide: true,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot } });
    current = child;
    pending = new Promise<string>((resolve,reject) => {
      const timeout = setTimeout(() => { child.kill("SIGKILL"); failed(); }, 30000);
      function failed() {
        clearTimeout(timeout);
        if (current === child) { current = undefined; pending = undefined; address = ""; }
        reject(Error("临时隧道启动失败，请检查 cloudflared 和网络"));
      }
      child.once("error", failed);
      child.once("close", failed);
      for (const stream of [child.stdout, child.stderr]) {
        let tail = "";
        stream.setEncoding("utf8").on("data", chunk => {
          if (current !== child || address) return;
          tail = (tail + chunk).slice(-4096);
          const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|\|)/i.exec(tail);
          if (match) {
            clearTimeout(timeout);
            address = match[0].toLowerCase();
            resolve(address);
          }
        });
      }
    });
    return pending;
  }
  async function close() {
    const child = current;
    if (!child) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.kill();
    });
  }
  return { open, close, address: () => address };
}

export function sharing(db: DatabaseSync, config: Sharing | undefined, tunnel = quickTunnel(config?.port ?? 0)) {
  db.exec(`CREATE TABLE IF NOT EXISTS page_shares(
      version TEXT PRIMARY KEY, token TEXT UNIQUE, origin TEXT, requested INTEGER, mode TEXT
    );
    CREATE TRIGGER IF NOT EXISTS remove_page_share AFTER DELETE ON pages
    BEGIN DELETE FROM page_shares WHERE version=OLD.version; END;`);
  const quick = config?.address === "quick";
  const origin = () => quick ? tunnel.address() : config?.address;
  const clear = () => db.prepare("DELETE FROM page_shares WHERE mode='quick'").run();
  function revoke(version: string) {
    return db.prepare("DELETE FROM page_shares WHERE version=?").run(version).changes;
  }
  async function share(version: string) {
    if (!config) throw Error("请先配置 PI_PAGE_PUBLIC_URL");
    const key = randomBytes(24).toString("base64url");
    db.prepare(`INSERT INTO page_shares(version,token,origin,requested,mode)
      SELECT version,?,?,?,? FROM pages WHERE version=?
      ON CONFLICT(version) DO UPDATE SET requested=excluded.requested,
      token=CASE WHEN mode=excluded.mode THEN token ELSE excluded.token END,
      origin=CASE WHEN mode=excluded.mode THEN origin ELSE excluded.origin END,mode=excluded.mode`)
      .run(key, quick ? "" : config.address, Date.now(), config.address, version);
    const find = db.prepare("SELECT token,origin FROM page_shares WHERE version=? AND mode=?");
    for (let i=0;i<330;i++) {
      const row = find.get(version,config.address);
      if (!row) throw Error("分享已失效或临时隧道不可用");
      if (row.origin) return { url: row.origin + "/shared/" + row.token + "/", temporary: quick, version };
      await sleep(100);
    }
    db.prepare("DELETE FROM page_shares WHERE version=? AND origin='' AND token=?").run(version,key);
    throw Error("未取得隧道地址，请检查常驻服务");
  }
  let active: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closing = false;
  async function refresh() {
    if (!quick || closing) return;
    if (!tunnel.address()) db.exec("DELETE FROM page_shares WHERE mode='quick' AND origin!=''");
    db.prepare("DELETE FROM page_shares WHERE mode='quick' AND origin='' AND requested<?").run(Date.now()-33000);
    if (!db.prepare("SELECT 1 FROM page_shares WHERE mode='quick' AND origin=''").get()) {
      if (tunnel.address() && !db.prepare("SELECT 1 FROM page_shares WHERE mode='quick'").get()) await tunnel.close();
      return;
    }
    const url = await tunnel.open();
    if (!closing) db.prepare("UPDATE page_shares SET origin=? WHERE mode='quick' AND origin=''").run(url);
  }
  function start() {
    clear();
    if (!quick) return;
    timer = setInterval(() => {
      active ??= refresh().catch(() => {
        try { clear(); } catch { /* A busy store will be retried on the next tick. */ }
        console.error("临时页面隧道不可用，请检查 cloudflared 和网络");
      }).finally(() => { active = undefined; });
    }, 400);
  }
  return { share, revoke, origin, start, async close() {
    closing = true;
    clearInterval(timer);
    await tunnel.close();
    await active;
    if (quick) clear();
  } };
}
