import type { ModelViewerCommand } from "./model-viewer-protocol";

/** The script native injects to run one command on the page. */
export function modelViewerInjection(command: ModelViewerCommand): string {
  return `window.t3ModelViewer&&window.t3ModelViewer.command(${JSON.stringify(command).replace(/</g, "\\u003c")});true;`;
}

/** The page's whole document: the bundled viewer script and pin styles, on the theme colour. */
export function modelViewerDocument(script: string, background: string): string {
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const safeBackground = JSON.stringify(background).replace(/</g, "\\u003c");
  const crashed = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"crashed"}));`;
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html, body { height: 100%; margin: 0; overflow: hidden; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
  #viewport { position: absolute; inset: 0; overflow: hidden; }
  #pins { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
  .pin { position: absolute; left: 0; top: 0; width: 44px; height: 44px; padding: 0; border: 0; background: none; pointer-events: auto; display: flex; align-items: center; justify-content: center; }
  .pin span { box-sizing: border-box; width: 22px; height: 22px; border-radius: 11px; border: 1.5px solid #fff; background: var(--pin, #346bf1); color: #fff; display: flex; align-items: center; justify-content: center; font: 500 12px/1 system-ui, sans-serif; }
  .pin[data-active="true"] span { box-shadow: 0 0 0 3px color-mix(in srgb, var(--pin, #346bf1) 45%, transparent); }
  .pin[data-stale="true"] span { background: rgba(0,0,0,.6); border: 1.2px solid #a1a1a1; color: #a1a1a1; }
  .pin[data-behind="true"] { opacity: .45; }
</style></head><body><script>document.body.style.background=${safeBackground};window.addEventListener("error",function(){${crashed}});\n${safeScript}\ntry{window.t3ModelViewer=T3ModelViewer.start();}catch(e){${crashed}}</script></body></html>`;
}
