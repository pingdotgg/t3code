import type { PluginCsp } from "@t3tools/contracts";
import {
  buildSandboxContentSecurityPolicy,
  DEFAULT_SANDBOX_CSP_MAX_DOMAIN_LENGTH,
  DEFAULT_SANDBOX_CSP_MAX_DOMAINS,
  injectHtmlCspMeta,
  readSandboxCsp,
} from "./sandboxCsp.ts";

/**
 * Sandboxed plugin panels deliberately omit `allow-same-origin` and `allow-top-navigation`
 * so untrusted panel scripts run in an opaque origin with no host cookie/storage/DOM access.
 */
export const PLUGIN_IFRAME_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-downloads" as const;

const PLUGIN_CSP_MAX_DOMAINS = DEFAULT_SANDBOX_CSP_MAX_DOMAINS;
const PLUGIN_CSP_MAX_DOMAIN_LENGTH = DEFAULT_SANDBOX_CSP_MAX_DOMAIN_LENGTH;

export function readPluginCsp(value: unknown): PluginCsp | undefined {
  return readSandboxCsp(value, {
    maxDomains: PLUGIN_CSP_MAX_DOMAINS,
    maxDomainLength: PLUGIN_CSP_MAX_DOMAIN_LENGTH,
  });
}

/**
 * Normalizes a signed `/api/assets/<token>/...` URL to just `${origin}/api/assets/<token>/`
 * so opaque-origin plugin frames can load sibling ES modules without exposing any other host route.
 */
export function normalizePluginAssetCspPrefix(assetUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(assetUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return undefined;
  }
  const match = /^\/api\/assets\/(?!\.{1,2}(?:\/|$))([\w.-]+)(?:\/|$)/.exec(url.pathname);
  if (!match) {
    return undefined;
  }
  return `${url.origin}/api/assets/${match[1]}/`;
}

export interface PluginCspOptions {
  readonly assetPrefixUrl?: string;
  readonly allowInlineScripts?: boolean;
  readonly allowInlineStyles?: boolean;
}

export function pluginContentSecurityPolicy(
  csp: PluginCsp | undefined,
  options?: PluginCspOptions,
): string {
  const assetPrefix =
    options?.assetPrefixUrl !== undefined
      ? normalizePluginAssetCspPrefix(options.assetPrefixUrl)
      : undefined;
  return buildSandboxContentSecurityPolicy(csp, {
    ...(assetPrefix !== undefined ? { extraResourceSources: [assetPrefix] } : {}),
    ...(options?.allowInlineScripts !== false ? { extraScriptSrc: ["'unsafe-inline'"] } : {}),
    ...(options?.allowInlineStyles !== false ? { extraStyleSrc: ["'unsafe-inline'"] } : {}),
  });
}

export function injectPluginCsp(
  html: string,
  csp: PluginCsp | undefined,
  options?: PluginCspOptions,
): string {
  return injectHtmlCspMeta(html, pluginContentSecurityPolicy(csp, options));
}

export function injectPluginDocumentBootstrap(
  html: string,
  options?: {
    readonly initialTheme?: "light" | "dark";
    readonly channel?: string;
  },
): string {
  const channel = options?.channel ?? "t3-plugin-bridge";
  const initialTheme = options?.initialTheme ?? null;
  const bootstrap = `<script>
(() => {
  const applyTheme = (theme) => {
    if (theme === "light" || theme === "dark") {
      document.documentElement.style.colorScheme = theme;
    }
  };
  applyTheme(${JSON.stringify(initialTheme)});
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || msg.channel !== ${JSON.stringify(channel)} || msg.version !== 1) return;
    if (msg.kind === "notification" && (msg.event === "themeChanged" || msg.event === "contextChanged")) {
      applyTheme(msg.payload?.theme);
    } else if (msg.kind === "response" && msg.ok === true && msg.result && typeof msg.result.theme === "string") {
      applyTheme(msg.result.theme);
    }
  });
})();
</script>`;
  const prefix =
    /^\uFEFF?\s*<!doctype[^>]*>\s*(?:<meta\s+http-equiv="Content-Security-Policy"[^>]*>)?/i.exec(
      html,
    );
  return prefix
    ? `${prefix[0]}${bootstrap}${html.slice(prefix[0].length)}`
    : `<!doctype html>${bootstrap}${html}`;
}

/**
 * Builds the relay HTML document used by mobile WebViews (`apps/mobile` and `apps/mobile-nitro`)
 * so untrusted plugin documents stay inside an opaque-origin `iframe` without `allow-same-origin`
 * and cannot directly invoke `ReactNativeWebView.postMessage` or spoof relay messages.
 */
export function buildPluginRelayHtml(src: string, secret: string): string {
  const scriptValue = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><script>(function(){
var frame=document.createElement("iframe"),secret=${scriptValue(secret)},live=true,loaded=false;
var send=function(m){if(window.ReactNativeWebView&&window.ReactNativeWebView.postMessage){window.ReactNativeWebView.postMessage(JSON.stringify({secret:secret,message:m}));}};
var stop=function(reason){live=false;send({t3:reason});};
window.addEventListener("pagehide",function(e){if(e.isTrusted&&live)stop("navigated");});
frame.addEventListener("load",function(){
  if(!live)return;
  if(loaded){stop("navigated");return;}
  loaded=true;
  send({t3:"loaded"});
});
window.addEventListener("message",function(e){
  if(!live)return;
  if(e.source===window){
    if(e.data&&typeof e.data==="object"&&"t3Host" in e.data&&frame.contentWindow){frame.contentWindow.postMessage(e.data.t3Host,"*");}
    return;
  }
  if(e.source!==frame.contentWindow)return;
  send(e.data);
});
window.__t3PluginReceive=function(m){if(live&&frame.contentWindow)frame.contentWindow.postMessage(m,"*");};
frame.setAttribute("sandbox",${scriptValue(PLUGIN_IFRAME_SANDBOX)});
frame.setAttribute("referrerpolicy","no-referrer");
frame.src=${scriptValue(src)};
document.body.append(frame);
})();</script></body></html>`;
}
