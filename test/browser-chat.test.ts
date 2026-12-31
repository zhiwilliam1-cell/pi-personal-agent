import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { browserChat } from "../src/browser-chat.ts";
import { pageStore } from "../src/pages.ts";
import { setupMailbox,enqueue } from "../src/mailbox.ts";
import { attachments } from "../src/attachments.ts";

const origin = "http://127.0.0.1:39557";
function fixture(t:TestContext){
  const db=new DatabaseSync(":memory:");
  setupMailbox(db);
  const files=attachments(db);
  t.after(async()=>{await files.close();db.close();});
  let time=Date.now();
  const open=()=>browserChat(db,origin,()=>time);
  const store=open();
  const link=store.issue();
  async function call(action:string,cookie="",form?:FormData,from=origin,shared=false){
    const body=new Response(form);
    const req=Object.assign(Readable.from(form?[Buffer.from(await body.arrayBuffer())]:[]),{
      method:!action||action==="messages"&&!form?"GET":"POST",
      url:new URL(link.url).pathname+action,
      headers:{cookie,origin:from,"x-pi-chat":"1",host:new URL(origin).host,"content-type":body.headers.get("content-type")},
    });
    const res={status:0,cookie:"",body:"",setHeader(key:string,val:string){if(key==="Set-Cookie")this.cookie=val.split(";")[0]},
      writeHead(code:number){this.status=code},end(text:string){this.body=text}};
    await pageStore(db,39557,()=>time).handle(req as unknown as IncomingMessage,res as unknown as ServerResponse,shared);
    return res;
  }
  return {db,files,open,store,link,call,advance:(ms:number)=>{time+=ms}};
}
const hour=3600000;
test("only a local first browser can start a chat and closing the link revokes access",async t=>{
  const {call,store,link}=fixture(t);
  assert.equal((await call("","",undefined,origin,true)).status,404);
  assert.equal((await call("")).status,200);
  assert.equal((await call("start","",undefined,"https://example.org")).status,403);
  const first=await call("start");
  assert.ok(first.cookie);
  assert.equal((await call("start")).status,403);
  assert.equal((await call("messages","pi_chat=bad")).status,403);
  assert.equal((await call("messages",first.cookie)).status,200);
  assert.equal(store.list()[0].id,link.id);
  assert.ok(!JSON.stringify(store.list()).includes(link.url.split("/")[4]));
  assert.equal((await call("done",first.cookie)).status,200);
  assert.equal((await call("messages",first.cookie)).status,410);
});
test("unclaimed links expire in an hour and polling does not extend a browser session",async t=>{
  const {advance,call,open}=fixture(t);
  open().issue();
  const {cookie}=await call("start");
  advance(hour);
  assert.equal(open().list().length,1);
  advance(hour*22);
  assert.equal((await call("messages",cookie)).status,200);
  advance(hour);
  assert.equal((await call("messages",cookie)).status,410);
});
test("browser sends are atomic, retry-safe and share only local history",async t=>{
  const {db,files,link,open,call,advance}=fixture(t);
  const {cookie}=await call("start");
  advance(hour*23);
  const form=new FormData();
  form.set("text","draft");
  form.set("id","request-1");
  form.set("file",new Blob(["sample"],{type:"text/plain"}),"notes.txt");
  assert.equal((await call("messages",cookie,form,"https://example.org")).status,403);
  assert.equal((await call("messages",cookie,form)).status,200);
  assert.equal((await call("messages",cookie,form)).status,200);
  form.set("text","changed");
  assert.equal((await call("messages",cookie,form)).status,409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get()?.n,1);
  const event=JSON.parse(String(db.prepare("SELECT event FROM inbox").get()?.event));
  assert.equal(event.channel,"local");
  assert.equal(Buffer.from((await files.load(event))[0].bytes!).toString(),"sample");
  enqueue(db,{...event,id:"external",channel:"telegram:7",text:"private-remote"},Date.now());
  enqueue(db,{...event,id:"chat:terminal",text:"terminal message"},Date.now());
  advance(hour*2);
  const history=await call("messages",cookie);
  assert.match(history.body,/terminal message/);
  assert.doesNotMatch(history.body,/private-remote/);
  assert.match(history.body,/notes.txt/);
  assert.equal(open().revoke(link.id).removed,1);
  assert.equal((await call("messages",cookie)).status,410);
});
