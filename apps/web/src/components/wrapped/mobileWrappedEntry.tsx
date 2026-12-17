import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { HorizonGabrielWrapped } from "./HorizonGabrielWrapped";

declare global {
  interface Window {
    __WRAPPED_MODEL__?: WrappedStoryModel;
    __WRAPPED_INSETS__?: { readonly top: number; readonly bottom: number };
    ReactNativeWebView?: { postMessage: (msg: string) => void };
  }
}

function sendToNative(payload: Record<string, unknown>) {
  const rn = window.ReactNativeWebView;
  if (!rn) return;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- ReactNativeWebView.postMessage takes a single string argument
  rn.postMessage(JSON.stringify(payload));
}

function installNativeShareBridge() {
  if (!window.ReactNativeWebView) return;
  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function bridgedClick() {
    if (this.download && this.href.startsWith("blob:")) {
      const filename = this.download;
      void fetch(this.href)
        .then((res) => res.blob())
        .then(
          (blob) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(String(reader.result ?? ""));
              reader.onerror = () => reject(new Error("read failed"));
              reader.readAsDataURL(blob);
            }),
        )
        .then((dataUrl) => {
          sendToNative({ type: "share-png", filename, dataUrl });
        })
        .catch(() => {});
      return;
    }
    origClick.call(this);
  };
}

function MobileWrappedApp({ model }: { readonly model: WrappedStoryModel }) {
  const [hideMoney, setHideMoney] = useState(false);
  return (
    <HorizonGabrielWrapped
      model={model}
      initialBeatIndex={1}
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      onClose={() => sendToNative({ type: "close" })}
      onOpenUsage={() => sendToNative({ type: "close" })}
    />
  );
}

function mount() {
  const rootEl = document.getElementById("root");
  const model = window.__WRAPPED_MODEL__;
  if (!rootEl || !model) return;
  installNativeShareBridge();

  const insets = window.__WRAPPED_INSETS__ ?? { top: 0, bottom: 0 };
  const style = document.createElement("style");
  style.textContent = `
    .hz-head { top: calc(${insets.top}px + 10px) !important; }
    .hz-copy { top: calc(${insets.top}px + 54px) !important; }
    .hz-transport { bottom: calc(${insets.bottom}px + 14px) !important; gap: 16px !important; }
    .hz-root .hz-tbtn { width: 52px !important; height: 52px !important; }
    .hz-ring-svg { width: 52px !important; height: 52px !important; }
    .hz-fbar { bottom: calc(${insets.bottom}px + 14px) !important; }
  `;
  document.head.appendChild(style);

  createRoot(rootEl).render(<MobileWrappedApp model={model} />);
}

mount();
