export function chatView(nonce:string, bound:boolean) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
<title>聊天 · Pi Personal Agent</title>
<style>
*{box-sizing:border-box}body{margin:0;height:100dvh;background:#fafbf8;color:#153c35;font:16px/1.65 system-ui,sans-serif;display:grid;grid-template-rows:auto minmax(0,1fr) auto}
[hidden]{display:none!important}button,textarea{font:inherit;color:inherit}button{background:none;border:0;cursor:pointer;padding:8px;border-radius:12px}button:hover{background:#e9f0eb}button:disabled{opacity:.5}
:focus-visible{outline:3px solid #be8027;outline-offset:3px}
header,footer{background:white;padding:12px max(16px,calc((100vw - 800px)/2));display:flex;align-items:center;gap:12px}
header{border-bottom:1px solid #e1e9e5}header button{margin-left:auto;font-size:14px}
.logo,#send,#start{display:grid;place-items:center;color:white;background:#126552;width:40px;height:40px;border-radius:14px}
.logo{font:bold 26px Georgia}.brand{font-weight:650;line-height:1.4}
small{color:#627970;font-size:13px;display:block;font-weight:400}#status:before{content:"";display:inline-block;width:7px;height:7px;background:#329b78;border-radius:50%;margin-right:6px}
main{overflow:auto}section{max-width:800px;margin:0 auto;padding:24px 16px}
#intro,#empty{min-height:100%;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}
h1{font-size:clamp(24px,5vw,32px);margin:18px 0 0;letter-spacing:-.04em}p{color:#577168;max-width:390px;margin:8px 0 24px}
#start{width:auto;height:auto;padding:10px 30px}#messages{display:flex;flex-direction:column;gap:18px}
article{max-width:88%;align-self:flex-start;white-space:pre-wrap;overflow-wrap:anywhere}
article.mine{align-self:flex-end;padding:10px 16px;background:#deeee5;border-radius:18px 18px 4px 18px}
article:not(.mine) small:first-child{font-weight:650;color:#126552;margin-bottom:4px}
footer{display:block;padding-bottom:max(14px,env(safe-area-inset-bottom));background:transparent}
form{background:white;padding:10px;border:1px solid #cfded6;border-radius:22px;box-shadow:0 4px 18px #123c3210;display:flex;align-items:flex-end;gap:5px}
form:focus-within{border-color:#558777}textarea{flex:1;border:none;resize:none;outline:none!important;padding:7px 4px;min-width:0;max-height:140px}
#send{flex:none}svg{display:block;width:22px;height:22px}#fileName{overflow-wrap:anywhere}#notice{color:#994620;font-size:14px}a{color:#146651}
</style><body>
<header><span class="logo">π</span><div class="brand">Pi Personal Agent<small id="status">本机对话</small></div><button id="done" hidden>结束会话</button></header>
<main><section id="intro"><div class="logo">π</div><h1>连接你的助手</h1><p>此链接可以查看本机聊天并使用助手的权限。点击开始后，只有这个浏览器可以继续使用它。</p><button id="start">开始聊天</button></section>
<section id="empty" hidden><h1>今天想做什么？</h1><p>这里和终端共用一段对话。可以直接提问，也可以附上一份文件。</p></section>
<section id="messages" role="log" hidden></section></main>
<footer><div id="notice" role="alert"></div><button id="fileName" hidden></button>
<form hidden><input hidden type="file" id="file"><button type="button" id="attach" aria-label="添加附件"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M20 12 12 20a6 6 0 1 1-8-9l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8"/></svg></button>
<textarea rows="1" aria-label="消息" placeholder="给助手发消息"></textarea><button id="send" aria-label="发送"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20V4m-7 7 7-7 7 7"/></svg></button></form></footer>
<script nonce="${nonce}">
const $=id=>document.querySelector(id), form=$("form"), text=$("textarea"), file=$("#file"), log=$("#messages"), main=$("main"), notice=$("#notice");
let active=false, loading=false, last="", timer, key=crypto.randomUUID();
function end(){
  active=false;clearInterval(timer);log.replaceChildren();text.value=file.value="";form.hidden=log.hidden=$("#done").hidden=$("#empty").hidden=$("#fileName").hidden=true;
  $("#intro").hidden=false;$("#start").hidden=true;$("h1").textContent="会话已结束";$("p").textContent="如需继续，请从终端生成新链接。";$("#status").textContent="已断开";
}
async function api(path,body){
  const r=await fetch("./"+path,{method:body?"POST":"GET",body,headers:{"X-Pi-Chat":"1"},cache:"no-store",redirect:"error"});
  if(r.status===403||r.status===410){end();throw Error("链接已失效或已绑定其他浏览器")}
  if(!r.ok)throw Error("请求失败，请检查内容后重试");
  return r.json();
}
function bubble(value,mine,extra){
  const el=document.createElement("article");
  if(mine)el.className="mine";else {const label=document.createElement("small");label.textContent="Pi";el.append(label)}
  // Only link to the local service's known page formats. Never parse model HTML.
  const prefix=location.origin+"/";
  let offset=0;
  for(const match of value.matchAll(/https?:[/][/][^\\s<>"]+/g)){
    const raw=match[0];
    if(!raw.startsWith(prefix))continue;
    const path=/^(?:s[/][a-zA-Z0-9_-]{32}(?![a-zA-Z0-9_-])|p[/][a-zA-Z0-9_-]{32}[/])/.exec(raw.slice(prefix.length));
    if(!path)continue;
    const a=document.createElement("a");
    a.href=prefix+path[0];a.target="_blank";a.rel="noopener noreferrer";
    a.textContent=path[0].startsWith("s/")?"打开本机密钥录入页":"打开本机页面";
    el.append(document.createTextNode(value.slice(offset,match.index)),a);
    offset=match.index+a.href.length;
  }
  el.append(document.createTextNode(value.slice(offset)));
  if(extra){const note=document.createElement("small");note.textContent=extra;el.append(note)}
  log.append(el);
}
async function poll(){
  if(loading||!active)return;
  loading=true;
  try{
    const data=await api("messages");
    if(!active)return;
    const rows=data.messages, running=rows.find(m=>m.state==="running"), waiting=rows.filter(m=>m.state==="pending").length;
    $("#status").textContent=(running?"正在处理":waiting?"等待处理 "+waiting+" 条":"已连接")+(data.helpers?" · 后台任务 "+data.helpers:"");
    const next=JSON.stringify(rows);
    if(last===next)return;
    const near=!last||main.scrollHeight-main.clientHeight-main.scrollTop<100;
    last=next;log.replaceChildren();log.hidden=!rows.length;$("#empty").hidden=!!rows.length;
    for(const m of rows){
      if(m.text)bubble(m.text,true,[...(JSON.parse(m.files||"[]")).map(f=>f.name),m.reaction].filter(Boolean).join(" · "));
      if(m.answer)bubble(m.answer,false);
      else if(m.state==="failed")bubble("本轮未完成，请检查模型配置和网络。",false);
      else if(m.state==="done")bubble("本轮已完成，未发送文字。",false);
    }
    if(near)main.scrollTop=main.scrollHeight;
  }catch{if(active)$("#status").textContent="连接中断，正在重试"}finally{loading=false}
}
function enter(){active=true;$("#intro").hidden=true;$("#done").hidden=form.hidden=false;poll();timer=setInterval(poll,1200)}
$("#start").onclick=async()=>{try{await api("start","1");enter()}catch(e){notice.textContent=e.message}};
$("#done").onclick=async()=>{try{await api("done","1");end()}catch(e){notice.textContent=e.message}};
$("#attach").onclick=()=>file.click();
file.onchange=()=>{
  key=crypto.randomUUID();notice.textContent="";
  if(file.files[0]?.size>10485760){file.value="";notice.textContent="附件不能超过 10 MiB"}
  $("#fileName").hidden=!file.files.length;$("#fileName").textContent=(file.files[0]?.name||"")+" ×";
};
$("#fileName").onclick=()=>{file.value="";file.onchange()};
text.oninput=()=>{key=crypto.randomUUID();text.style.height="auto";text.style.height=text.scrollHeight+"px"};
text.onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();form.requestSubmit()}};
form.onsubmit=async e=>{
  e.preventDefault();if(!active||$("#send").disabled||(!text.value.trim()&&!file.files.length))return;
  const data=new FormData(),pending=key;data.set("id",key);data.set("text",text.value);if(file.files.length)data.set("file",file.files[0]);
  $("#send").disabled=true;notice.textContent="";
  try{await api("messages",data);if(key===pending){text.value=file.value="";file.onchange();text.oninput()}await poll();main.scrollTop=main.scrollHeight}
  catch(e){notice.textContent=e.message}finally{$("#send").disabled=false}
};
if(${bound})enter();
</script></body></html>`;
}
