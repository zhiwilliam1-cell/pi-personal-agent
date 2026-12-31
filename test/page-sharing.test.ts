import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setupMailbox } from "../src/mailbox.ts";
import { pageStore } from "../src/pages.ts";
import { quickTunnel, sharing, sharingConfig } from "../src/page-sharing.ts";

const site = "https://forms.example.org";
const origin = { channel:"local",thread:"",reason:"direct" as const };
const publish = { action:"publish",name:"plan",html:"<h1>Hello</h1>" };
const share = { action:"share",name:"plan" };

function setup(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  setupMailbox(db);
  const open = () => pageStore(db,39000,Date.now,{port:39001,address:site});
  const store = open();
  const page = store.manage(origin,publish);
  if (!("url" in page) || !page.url || !page.version) throw Error("missing URL");
  const version = page.version;
  async function call(url:string,shared:boolean,submit=false,source=site,host=shared?"forms.example.org":"127.0.0.1:39000") {
    const req = Object.assign(Readable.from(submit ? [Buffer.from(JSON.stringify({version,fields:[["action","yes"]]}))] : []),{
      url:new URL(url).pathname+(submit?"submit":""),method:submit?"POST":"GET",
      headers:{host,origin:source,"content-type":"application/json","x-forwarded-host":"forms.example.org"},
    });
    const res={status:0,setHeader(){},writeHead(code:number){this.status=code;},end(){}};
    await open().handle(req as unknown as IncomingMessage,res as unknown as ServerResponse,shared);
    return res.status;
  }
  return {db,open,store,page:{url:page.url,version:page.version},call};
}

test("sharing requires explicit configuration and independent listeners", t=>{
  const {db}=setup(t);
  for(const url of ["http://public.example","https://user:pwd@example.org","https://example.org/sub","https://example.org/?a=b"])
    assert.throws(()=>sharingConfig(39000,url));
  assert.throws(()=>sharingConfig(39000,site,"39000"));
  assert.deepEqual(sharingConfig(39000,site+"/","39001"),{port:39001,address:site});
  assert.equal(sharingConfig(39000,""),undefined);
  assert.throws(()=>pageStore(db,39000,Date.now,sharingConfig(39000,site)).action({...origin,reason:"page"},share));
});

test("private and shared routes stay isolated after restart, origin is checked before enqueue", async t=>{
  const {db,store,page,call,open}=setup(t);
  const result=await store.action(origin,share);
  if(!("url" in result)||!result.url) throw Error("missing URL");
  const url=result.url;
  assert.ok(url.startsWith(site+"/shared/"));
  assert.equal(await call(page.url,true),404);
  assert.equal(await call(url,false),404);
  assert.equal(await call(url,true,false,site,"invalid.example"),404);
  assert.equal(await call(url,true),200);
  assert.equal(await call(url,true,true,"https://wrong.example"),403);
  assert.equal(await call(url,true,true,site,"127.0.0.1:39001"),201);
  assert.equal(await call(page.url,false,true,"http://127.0.0.1:39000"),200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get()?.n,1);
  await open().action(origin,{...share,action:"unshare"});
  assert.equal(await call(url,true),410);
  assert.equal(await call(page.url,false),200);
  const again=await store.action(origin,share);
  if(!("url" in again)||!again.url) throw Error("missing URL");
  assert.notEqual(again.url,url);
  store.manage(origin,{...publish,html:"new private version"});
  assert.equal(await call(again.url,true),410);
  assert.equal(await call(page.url,false),200);
});

test("temporary shares launch once on demand and stop when revoked", async t=>{
  const {db,page}=setup(t);
  let address="",starts=0;
  const service=sharing(db,{port:39001,address:"quick"},{
    address:()=>address,
    async open(){ starts++; return address="https://unique.trycloudflare.com"; },
    async close(){ address=""; },
  });
  service.start();
  try {
    assert.equal(starts,0);
    const [a,b]=await Promise.all([service.share(page.version),service.share(page.version)]);
    assert.equal(a.url,b.url);
    assert.equal(a.temporary,true);
    assert.equal(starts,1);
    service.revoke(page.version);
    await t.waitFor(()=>assert.equal(address,""));
  } finally { await service.close(); }
});

test("tunnel parser ignores unrelated and lookalike URLs and captures split output", {skip:process.platform==="win32"},async t=>{
  const directory=mkdtempSync(join(tmpdir(),"mock-tunnel-"));
  const file=join(directory,"cloudflared");
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  writeFileSync(file,`#!/usr/bin/env node
if(process.argv.at(-1)!=="http://127.0.0.1:39001")process.exit(1);
console.log("https://abc.trycloudflare.com.evil.example/");
process.stderr.write("https://demo.trycloud");
setTimeout(()=>console.error("flare.com |"),25);
setInterval(()=>{},5000);
`,{mode:0o700});
  const tunnel=quickTunnel(39001,file);
  try {
    assert.equal(await tunnel.open(),"https://demo.trycloudflare.com");
    assert.equal(tunnel.address(),"https://demo.trycloudflare.com");
  } finally { await tunnel.close(); }
  assert.equal(tunnel.address(),"");
  await assert.rejects(quickTunnel(39001,join(directory,"absent")).open(),/cloudflared/);
});
