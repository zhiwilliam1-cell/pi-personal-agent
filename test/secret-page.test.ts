import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pageStore } from "../src/pages.ts";
import { secretPages } from "../src/secret-page.ts";
import { setupMailbox } from "../src/mailbox.ts";

const origin = "http://127.0.0.1:39551";
const source = { channel:"telegram:7", thread:"15", reason:"direct" as const };
const sample = "synthetic-only-55-test-value";
const name = "TEST_KEY";
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),"secret-page-"));
  const db = new DatabaseSync(join(root,"gateway.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  setupMailbox(db);
  t.after(()=>{ db.close(); rmSync(root,{recursive:true,force:true}); });
  let now = Date.now();
  const store = pageStore(db,39551,()=>now,{ port:39552,address:"https://example.org" });
  const links = secretPages(db,root,origin,()=>now);
  async function call(url:string,value?:string,from=origin,shared=false) {
    const req = Object.assign(Readable.from(value === undefined ? [] : [Buffer.from(JSON.stringify({value}))]),{
      method:value===undefined?"GET":"POST",url:new URL(url).pathname,
      headers:{ host:shared?"example.org":"127.0.0.1:39551",origin:from,"content-type":"application/json" },
    });
    const res = { status:0, text:"", headers:new Map<string,string>(),
      setHeader(key:string,val:string){this.headers.set(key,val);},
      writeHead(status:number){this.status=status;},end(text:string){this.text=text;} };
    await store.handle(req as unknown as IncomingMessage,res as unknown as ServerResponse,shared);
    return res;
  }
  const file = join(root,"secrets",name+".json");
  return { root,db,links,call,file,store,expire(){now+=3600000;} };
}

test("secret entry is local-only, origin checked and single use, with no value in SQLite or notification",async t=>{
  const {root,db,links,call,file,store}=fixture(t);
  const issued = await store.action(source,{action:"secret",name},"event1");
  assert.deepEqual(issued,links.create(source,name,"event1"));
  const {url}=links.create(source,name,"event1");
  assert.equal((await call(url,undefined,origin,true)).status,404);
  const page=await call(url);
  assert.equal(page.status,200);
  assert.equal(page.headers.get("Cache-Control"),"no-store");
  assert.match(page.headers.get("Content-Security-Policy")!,/frame-ancestors 'none'/);
  assert.match(page.text,/type="password"/);
  assert.equal((await call(url,sample,"https://example.org")).status,403);
  assert.equal((await call(url," ")).status,400);
  assert.equal((await call(url,"x".repeat(8193))).status,400);
  const results=await Promise.all([call(url,sample),call(url,sample)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,410]);
  assert.equal((await call(url)).status,410);
  assert.equal(JSON.parse(readFileSync(file,"utf8")).value,sample);
  if(process.platform!=="win32") assert.equal(statSync(file).mode & 0o777,0o600);
  assert.throws(()=>links.create(source,name));
  const rows=db.prepare("SELECT event FROM inbox").all();
  assert.equal(rows.length,1);
  const event=JSON.parse(String(rows[0].event));
  assert.deepEqual([event.channel,event.thread,event.reason],[source.channel,source.thread,"page"]);
  assert.ok(!event.text.includes(sample));
  for(const entry of readdirSync(root).filter(e=>e.startsWith("gateway.sqlite")))
    assert.ok(!readFileSync(join(root,entry)).includes(sample));
});

test("reissue, cancellation, expiry and name validation never change existing files",async t=>{
  const {links,call,file,expire}=fixture(t);
  for (const invalid of ["../KEY","a/b","NUL","a","A.txt","<script>"]) assert.throws(()=>links.create(source,invalid));
  assert.throws(()=>links.create({...source,reason:"page"},name));
  const first=links.create(source,name);
  const next=links.create(source,name);
  assert.equal((await call(first.url,sample)).status,410);
  assert.equal(links.cancel({...source,thread:"9"},name).removed,0);
  assert.equal(links.cancel(source,name).removed,1);
  assert.equal((await call(next.url,sample)).status,410);
  const old=links.create(source,name);
  expire();
  assert.equal((await call(old.url,sample)).status,410);
  const conflict=links.create(source,name);
  writeFileSync(file,"existing");
  assert.equal((await call(conflict.url,sample)).status,409);
  assert.equal(readFileSync(file,"utf8"),"existing");
});

test("recovery completes a linked file after a failed SQLite commit without replaying its value",async t=>{
  const {links,db,call,file,root}=fixture(t);
  const {url}=links.create(source,name);
  db.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.equal((await call(url,sample)).status,500);
  assert.equal(JSON.parse(readFileSync(file,"utf8")).value,sample);
  db.exec("DROP TRIGGER simulate_failure");
  const restart=secretPages(db,root,origin);
  restart.recover();
  restart.recover();
  assert.equal((await call(url,sample)).status,410);
  const rows=db.prepare("SELECT * FROM inbox").all();
  assert.equal(rows.length,1);
  assert.ok(!JSON.stringify(rows).includes(sample));
});

test("a symlink cannot redirect the secret directory",t=>{
  const {links,root}=fixture(t);
  mkdirSync(join(root,"outside"));
  symlinkSync(join(root,"outside"),join(root,"secrets"),"dir");
  assert.throws(()=>links.create(source,name));
  assert.deepEqual(readdirSync(join(root,"outside")),[]);
});
