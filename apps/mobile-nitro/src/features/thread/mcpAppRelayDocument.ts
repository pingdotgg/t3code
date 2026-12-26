import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";

/**
 * apps/mobile's mcpAppRelayDocument. Android exposes ReactNativeWebView to every frame; only the
 * relay knows the secret and can attest activation. Host messages arrive as `{t3Host}` events this
 * window posts to itself, a source no frame can claim. The frame is fixed because heights in flow,
 * `vh` included, are zero in the Android view.
 */
export function mcpAppRelayDocument(src: string, allow: string, secret: string, proof: string) {
  const scriptValue = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
  // oxlint-disable-next-line t3code/no-untranslated-copy -- The relay contains only HTML and JavaScript.
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;position:fixed;width:100%;height:100%}</style></head>
<body><script>(function(){
var frame=document.createElement("iframe"),secret=${scriptValue(secret)},proof=${scriptValue(proof)};
var port,live=true,loaded=false,timeout,unconfirmed=new Map(),probe=0;
var send=function(m){var u=navigator.userActivation;window.ReactNativeWebView.postMessage(JSON.stringify({secret:secret,active:!!(u&&u.isActive)&&document.activeElement===frame,message:m}));};
var dispose=function(){
  live=false;
  clearTimeout(timeout);
  if(port){port.onmessage=null;port.close();port=undefined;}
  unconfirmed.clear();
};
var stop=function(reason){dispose();send({t3:reason});};
window.addEventListener("pagehide",function(e){if(e.isTrusted&&live)stop(port?"navigated":"unlinked");});
frame.addEventListener("load",function(){
  if(!live)return;
  if(loaded)stop(port?"navigated":"unlinked");
  else if(!port)timeout=setTimeout(function(){stop("unlinked");},${MCP_APP_DOCUMENT_TIMEOUT_MS});
  loaded=true;
});
window.addEventListener("message",function(e){
  if(!live)return;
  if(e.source===window){
    if(port&&e.data&&typeof e.data==="object"&&"t3Host" in e.data)port.postMessage({message:e.data.t3Host,origin:location.origin});
    return;
  }
  if(e.source!==frame.contentWindow)return;
  if(!port){
    if(!e.data||e.data.t3!==${scriptValue(MCP_APP_DOCUMENT_MESSAGE)}||e.data.proof!==proof||e.ports.length!==1){
      for(var candidate of e.ports)candidate.close();
      stop("unlinked");
      return;
    }
    clearTimeout(timeout);
    port=e.ports[0];
    port.onmessage=function(r){
      if(!live||!r.data)return;
      if(r.data.closed===true){stop("navigated");return;}
      var key=r.data.alive;
      if(!unconfirmed.has(key))return;
      var message=unconfirmed.get(key);
      unconfirmed.delete(key);
      send(message);
    };
    return;
  }
  if(unconfirmed.size>=256)return;
  unconfirmed.set(probe,e.data);
  port.postMessage({alive:probe++});
});
frame.setAttribute("sandbox","allow-scripts allow-forms");
frame.setAttribute("allow",${scriptValue(allow)});
frame.setAttribute("referrerpolicy","no-referrer");
frame.src=${scriptValue(src)};
document.body.append(frame);
})();</script></body></html>`;
}
