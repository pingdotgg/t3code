import type { WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { GTProvider, initializeGT, setLocale } from "gt-react";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { HorizonGabrielWrapped, type WrappedAppearance } from "./HorizonGabrielWrapped";

declare global {
  interface Window {
    __WRAPPED_MODEL__?: WrappedStoryModel;
    __WRAPPED_INSETS__?: { readonly top: number; readonly bottom: number };
    __WRAPPED_APPEARANCE__?: WrappedAppearance;
    __WRAPPED_LOCALE__?: string;
    __WRAPPED_TRANSLATIONS__?: Record<string, unknown>;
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

function MobileWrappedApp({
  model,
  appearance,
}: {
  readonly model: WrappedStoryModel;
  readonly appearance: WrappedAppearance;
}) {
  const [hideMoney, setHideMoney] = useState(false);
  return (
    <HorizonGabrielWrapped
      model={model}
      appearance={appearance}
      initialBeatIndex={1}
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      onToneChange={(dark) => sendToNative({ type: "tone", dark })}
      onClose={() => sendToNative({ type: "close" })}
    />
  );
}

async function mount() {
  const rootEl = document.getElementById("root");
  const model = window.__WRAPPED_MODEL__;
  if (!rootEl || !model) return;
  installNativeShareBridge();

  const insets = window.__WRAPPED_INSETS__ ?? { top: 0, bottom: 0 };
  const appearance: WrappedAppearance =
    window.__WRAPPED_APPEARANCE__ === "light" ? "light" : "dark";
  const style = document.createElement("style");
  style.textContent = `
    *, *::before, *::after { box-sizing: border-box; }
    .hz-head { top: calc(${insets.top}px + 10px) !important; }
    .hz-copy { top: calc(${insets.top}px + 54px) !important; }
    .hz-transport { bottom: calc(${insets.bottom}px + 14px) !important; }
  `;
  document.head.appendChild(style);

  const locale = window.__WRAPPED_LOCALE__ ?? "en";
  await initializeGT({
    defaultLocale: "en",
    locales: ["en", locale],
    loadTranslations: async (requested) =>
      requested === locale ? (window.__WRAPPED_TRANSLATIONS__ ?? {}) : {},
  });
  await setLocale(locale);

  createRoot(rootEl).render(
    <GTProvider>
      <MobileWrappedApp model={model} appearance={appearance} />
    </GTProvider>,
  );
}

void mount();
