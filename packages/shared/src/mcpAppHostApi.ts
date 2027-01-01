/**
 * `window.t3`, which T3 adds to every app's page. A new function needs its type in `T3HostApi`, a
 * line in the script, and a handler of the same name in `packages/client-runtime/src/threadWidgets/features.ts`.
 */
export const T3_HOST_API_VERSION = 1;
export const T3_HOST_API_PREFIX = "t3/";
export const T3_HOST_EVENT = "t3/event";

/** `chat`: in the conversation. `hidden`: running with nothing on screen. `peek`: the mini page. */
export type T3View = "chat" | "hidden" | "peek" | "panel" | "cover";
export type T3Tone = "info" | "success" | "warning" | "error";

export interface T3ThreadInfo {
  readonly title: string;
  readonly status: "idle" | "working" | "needs-you";
}
export interface T3Notification {
  readonly title: string;
  readonly body?: string;
  readonly tone?: T3Tone;
  /** A later notification with the same id replaces this one. */
  readonly id?: string;
  /** Comes back in the `notification` event when the user clicks it. */
  readonly data?: unknown;
}
export interface T3Status {
  readonly text?: string;
  readonly tone?: T3Tone;
  /** From 0 to 1, drawn as a ring around the icon. */
  readonly progress?: number;
}
export interface T3Command {
  readonly id: string;
  readonly title: string;
  /** False runs the command without opening the app. */
  readonly open?: boolean;
}
/** What the user has selected in the app, shown on the message box and sent with their message. */
export interface T3Context {
  readonly label: string;
  readonly text: string;
}
/** One JSON object the app and the thread's agents share. */
export type T3Data = Readonly<Record<string, unknown>>;
export interface T3HostEvents {
  readonly data: T3Data;
  readonly view: T3View;
  readonly thread: T3ThreadInfo;
  readonly notification: { readonly id: string; readonly data?: unknown };
  readonly command: { readonly id: string };
}

/** Calls that only do something resolve to whether T3 did it, and never reject. */
export interface T3HostApi {
  /** Resolves to false outside a T3 that has this API. */
  readonly ready: Promise<boolean>;
  readonly view: T3View;
  /** The thread the app's messages go to. */
  readonly thread: T3ThreadInfo | null;
  readonly data: T3Data;
  supports(name: string): boolean;
  on<Name extends keyof T3HostEvents>(
    name: Name,
    listener: (value: T3HostEvents[Name]) => void,
  ): () => void;

  notify(notification: string | T3Notification): Promise<boolean>;
  /** Clears one notification, or all of them. */
  clearNotifications(id?: string): Promise<boolean>;
  /** A count on the icon; 0 or null removes it. */
  setBadge(count: number | null): Promise<boolean>;
  setStatus(status: string | T3Status | null): Promise<boolean>;
  /** `icon` is an `<svg>` string or an image data URL. */
  setIdentity(identity: { readonly title?: string; readonly icon?: string }): Promise<boolean>;
  setCommands(commands: ReadonlyArray<T3Command>): Promise<boolean>;
  /** Draws the app itself in the mini page, at this height, while `view` is `peek` or `hidden`. */
  setPeek(peek: { readonly height: number } | null): Promise<boolean>;

  /** Only from a click in the app. */
  open(view?: "panel" | "cover"): Promise<boolean>;
  close(): Promise<boolean>;
  /** Merges into `data`: objects merge key by key, and `null` deletes a key. */
  save(patch: T3Data): Promise<boolean>;
  setContext(context: T3Context | null): Promise<boolean>;
  /** Sends to the thread. A pinned app sends at once, and only from a click in the app. */
  send(text: string): Promise<boolean>;
  /** Puts text in the thread's composer to edit and send. Only from a click in the app. */
  draft(text: string): Promise<boolean>;
  confirm(question: string): Promise<boolean>;
  /** Only from a click in the app. */
  copy(text: string): Promise<boolean>;
}

/** Of a notification's `data` as JSON. */
export const MAX_WIDGET_NOTIFICATION_DATA_LENGTH = 4096;
/** Of the data URL, as it is stored. */
export const MAX_WIDGET_ICON_LENGTH = 32 * 1024;

/** Shown only as an `<img>`, where an SVG can run no script and load nothing. */
export function widgetIconDataUrl(value: unknown): string | undefined {
  const icon = typeof value === "string" ? value.trim() : "";
  if (icon === "" || icon.length > MAX_WIDGET_ICON_LENGTH) return undefined;
  if (icon.startsWith("<svg")) {
    const svg = icon.includes("xmlns=")
      ? icon
      : icon.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
    const url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    return url.length > MAX_WIDGET_ICON_LENGTH ? undefined : url;
  }
  return /^data:image\/(?:svg\+xml|png|webp|jpeg)[;,]/i.test(icon) ? icon : undefined;
}

const HOST_API_SCRIPT = `<script>(function(){
if(window.parent===window||window.t3)return;
var host=window.parent,send=host.postMessage.bind(host),next=0,waiting=new Map(),listeners={},held=[],features=[],version=0,saving=0,newest=null,early=[];
function ask(name,params){return new Promise(function(resolve,reject){
  var id="t3:"+(++next);
  waiting.set(id,{resolve:resolve,reject:reject});
  send({jsonrpc:"2.0",id:id,method:"${T3_HOST_API_PREFIX}"+name,params:params||{}},"*");
});}
function apply(name,value){
  if(name==="view"){api.view=value;document.documentElement.dataset.t3View=value;}
  if(name==="thread")api.thread=value;
}
function isObject(value){return typeof value==="object"&&value!==null&&!Array.isArray(value);}
function merge(data,patch){
  var next=Object.assign({},data);
  Object.keys(patch).forEach(function(key){
    var value=patch[key];
    if(value===undefined)return;
    if(value===null)delete next[key];
    else next[key]=isObject(value)?merge(isObject(next[key])?next[key]:{},value):value;
  });
  return next;
}
// While a save is on its way, what arrives may not have it yet.
function receive(value){
  newest=value;
  if(saving||value.version<version)return;
  version=value.version;
  if(JSON.stringify(value.data)===JSON.stringify(api.data))return;
  api.data=value.data;
  fire("data",api.data);
}
function fire(name,value){
  var targets=listeners[name]||[];
  // A click that opened the app arrives before the app has started listening.
  if(!targets.length&&(name==="notification"||name==="command"))held.push([name,value]);
  targets.slice().forEach(function(listener){
    try{listener(value);}catch(error){setTimeout(function(){throw error;});}
  });
}
// Runs before the app's own listeners, so its MCP client never sees messages it did not ask for.
window.addEventListener("message",function(event){
  var message=event.data;
  if(event.source!==host||!message||message.jsonrpc!=="2.0")return;
  if(message.method==="${T3_HOST_EVENT}"){
    event.stopImmediatePropagation();
    var name=message.params.name,value=message.params.value;
    if(name==="data")return receive(value);
    apply(name,value);
    fire(name,value);
  }else if(message.method===undefined&&waiting.has(message.id)){
    event.stopImmediatePropagation();
    var entry=waiting.get(message.id);
    waiting.delete(message.id);
    if(message.error)entry.reject(new Error(message.error.message));else entry.resolve(message.result);
  }
});
var ready=ask("hello").then(function(hello){
  features=hello.features;
  if(hello.data){newest=hello.data;version=newest.version;api.data=early.reduce(merge,hello.data.data);}
  early=null;
  apply("view",hello.view);apply("thread",hello.thread);
  fire("view",hello.view);if(hello.thread)fire("thread",hello.thread);
  return true;
},function(){return false;});
function tell(name,params){return ready.then(function(){
  return features.includes(name)?ask(name,params).then(function(result){return result.done!==false;}):false;
}).catch(function(){return false;});}
var api={
  ready:ready,view:"chat",thread:null,data:{},
  supports:function(name){return features.includes(name);},
  on:function(name,listener){
    listeners[name]=(listeners[name]||[]).concat(listener);
    var due=held.filter(function(entry){return entry[0]===name;});
    held=held.filter(function(entry){return entry[0]!==name;});
    due.forEach(function(entry){fire(name,entry[1]);});
    return function(){listeners[name]=listeners[name].filter(function(entry){return entry!==listener;});};
  },
  notify:function(input){return tell("notify",typeof input==="string"?{title:input}:input);},
  clearNotifications:function(id){return tell("clearNotifications",{id:id});},
  setBadge:function(count){return tell("setBadge",{count:count});},
  setStatus:function(status){return tell("setStatus",{status:typeof status==="string"?{text:status}:status});},
  setIdentity:function(identity){return tell("setIdentity",identity);},
  setCommands:function(commands){return tell("setCommands",{commands:commands});},
  setPeek:function(peek){return tell("setPeek",{height:peek?peek.height:null});},
  open:function(view){return tell("open",{view:view});},
  close:function(){return tell("close");},
  send:function(text){return tell("send",{text:text});},
  draft:function(text){return tell("draft",{text:text});},
  confirm:function(question){return tell("confirm",{question:question});},
  copy:function(text){return tell("copy",{text:text});},
  setContext:function(context){return tell("setContext",{context:context});},
  save:function(patch){
    api.data=merge(api.data,patch);
    // Kept whole until the saved data is here, so a key taken away stays away.
    if(early)early.push(patch);
    saving++;
    return ready.then(function(){
      return features.includes("save")?ask("save",{patch:patch}):{value:null};
    }).then(function(result){return result.value;},function(){return null;}).then(function(saved){
      saving--;
      if(saved!==null)version=Math.max(version,saved);
      else if(newest)version=0;
      if(!saving&&newest)receive(newest);
      return saved!==null;
    });
  }
};
window.t3=api;
})();</script>`;

/** Goes after the captured CSP and before the app's own scripts. */
export function injectMcpAppHostApi(html: string): string {
  const prefix =
    /^(?:\uFEFF?\s*<!doctype[^>]*>\s*)?(?:<meta\s+http-equiv="Content-Security-Policy"[^>]*>)?/i.exec(
      html,
    )![0];
  return `${prefix || "<!doctype html>"}${HOST_API_SCRIPT}${html.slice(prefix.length)}`;
}
