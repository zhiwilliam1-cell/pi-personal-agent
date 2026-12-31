// The sandbox gets a form bridge, but no same-origin access to the link or parent.
const kit = `
:root{color-scheme:light;font:16px/1.62 system-ui,sans-serif;color:#193e37;background:#f7f8f4;--accent:#146851}
*{box-sizing:border-box}body{max-width:980px;margin:auto;padding:clamp(18px,5vw,48px);overflow-wrap:anywhere}
h1,h2,h3{line-height:1.25;letter-spacing:-.03em;margin:0 0 .6em}h1{font-size:clamp(26px,5vw,42px)}
p{color:#4b625d}form,article{padding:clamp(16px,4vw,32px);border-radius:18px;border:1px solid #d6e0dc;background:white;margin:24px 0}
label{display:block;font-weight:600;margin-bottom:16px}input,textarea,select,button{font:inherit;max-width:100%;accent-color:var(--accent)}
input:not([type=radio],[type=checkbox]),textarea,select{display:block;color:inherit;background:#fbfcfa;width:100%;padding:10px 12px;margin-top:6px;border:1px solid #a9bcb4;border-radius:8px}
textarea{min-height:104px;resize:vertical}button{cursor:pointer;background:var(--accent);border:0;color:white;border-radius:10px;padding:11px 22px;font-weight:600;margin:4px 6px 4px 0}
button:disabled{opacity:.55;cursor:default}:focus-visible{outline:3px solid #ce9224;outline-offset:3px}
table{border-collapse:collapse;width:100%;display:block;overflow:auto}th,td{padding:.65em;border-bottom:1px solid #d6e0dc;text-align:left}img,svg{max-width:100%}
`;
const bridge = `
addEventListener("submit", e => {
  e.preventDefault();
  const pairs = Array.from(new FormData(e.target,e.submitter));
  if (pairs.some(([,value])=>typeof value!=="string")) return;
  parent.postMessage({kind:"submit",pairs},"*");
}, true);
addEventListener("message", e => {
  if(e.source===parent) document.querySelectorAll("button,input[type=submit]").forEach(b=>b.disabled=e.data);
});
`;
const parentScript = `
const frame=document.querySelector("iframe"),statusBox=document.querySelector("output");
let busy=document.body.dataset.done==="true";
if(busy){
  const disable=()=>frame.contentWindow.postMessage(true,"*");
  frame.addEventListener("load",disable);
  disable();
}
addEventListener("message", async e=>{
  if(busy || e.source!==frame.contentWindow || e.data?.kind!=="submit")return;
  busy=true;
  frame.contentWindow.postMessage(true,"*");
  statusBox.textContent="正在提交…";
  try{
    const response=await fetch("./submit",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({version:document.body.dataset.version,fields:e.data.pairs})});
    if(response.status===409){statusBox.textContent="页面已更新，请刷新后重新确认";return}
    if(response.status===410){statusBox.textContent="此链接已失效";return}
    if(!response.ok)throw Error();
    statusBox.textContent=response.status===201?"已提交 · 助手已收到":"已提交过，无需重复操作";
  }catch{
    statusBox.textContent="提交失败，请检查内容或连接后重试";
    busy=false;
    frame.contentWindow.postMessage(false,"*");
  }
});
`;
export function pageView(html: string, version: string, nonce: string, done: boolean, shared = false) {
  const inner = '<!doctype html><meta charset="utf-8"><style>' + kit + '</style><script nonce="' + nonce +
    '">' + bridge + '</script>' + html;
  const escaped = inner.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pi Personal Agent</title><style>
body{margin:0;height:100dvh;display:grid;grid-template-rows:auto 1fr auto;font:14px system-ui;color:#154739;background:#fff}
header,output{display:flex;justify-content:space-between;gap:12px;padding:15px 5vw;border-bottom:1px solid #dae4dd}
header span{color:#567469}iframe{border:none;width:100%;height:100%}output{border-top:1px solid #dae4dd}
</style><body data-version="${version}" data-done="${done}"><header><b>Pi Personal Agent</b><span>${shared ? "分享页面" : "本机页面"} · ${version.slice(0,8)}</span></header>
<iframe title="助手页面" sandbox="allow-scripts allow-forms" srcdoc="${escaped}"></iframe>
<output role="status">${done ? "已提交过，无需重复操作" : "表单内容会发回原对话，请勿填写密码或密钥。"}</output>
<script nonce="${nonce}">${parentScript}</script></body></html>`;
}
