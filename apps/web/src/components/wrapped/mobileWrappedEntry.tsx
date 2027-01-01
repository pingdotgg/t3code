import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import { GTProvider, initializeGT, setLocale } from "gt-react";
import { createRoot } from "react-dom/client";

import type { CardFrame } from "./scene";
import type { ShareCardImage } from "./stage";
import { StoryLocaleContext } from "./storyLocale";
import { WrappedStory } from "./WrappedStory";

declare global {
  interface Window {
    __WRAPPED_REPORT__?: WrappedReport;
    __WRAPPED_INSETS__?: { readonly top: number; readonly bottom: number };
    __WRAPPED_APPEARANCE__?: CardFrame;
    __WRAPPED_LOCALE__?: string;
    __WRAPPED_FORMATTING_LOCALE__?: string;
    __WRAPPED_SAVES__?: boolean;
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

function toDataUrl(png: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read the card"));
    reader.readAsDataURL(png);
  });
}

const hand =
  (type: "share-png" | "save-png"): ShareCardImage =>
  async (png, filename) =>
    sendToNative({ type, filename, dataUrl: await toDataUrl(png) });
const shareWithNative = hand("share-png");
const saveWithNative = hand("save-png");

async function mount() {
  const rootEl = document.getElementById("root");
  const report = window.__WRAPPED_REPORT__;
  if (!rootEl || !report) return;

  const insets = window.__WRAPPED_INSETS__ ?? { top: 0, bottom: 0 };
  const appearance: CardFrame = window.__WRAPPED_APPEARANCE__ === "light" ? "light" : "dark";
  const style = document.createElement("style");
  style.textContent = `
    *, *::before, *::after { box-sizing: border-box; }
    .hz-transport { bottom: calc(${insets.bottom}px + 14px) !important; }
  `;
  document.head.appendChild(style);
  // Nitro's Android web view lays the page out zero pixels high, so `vh` and percentages are 0 there.
  const measured = document.createElement("style");
  const measure = () => {
    measured.textContent = `.hz-root, .hz-root .hz-canvas { width: ${window.innerWidth}px; height: ${window.innerHeight}px; }`;
  };
  measure();
  window.addEventListener("resize", measure);
  document.head.appendChild(measured);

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
      <StoryLocaleContext value={window.__WRAPPED_FORMATTING_LOCALE__ ?? locale}>
        <WrappedStory
          report={report}
          appearance={appearance}
          shareImage={window.ReactNativeWebView ? shareWithNative : undefined}
          saveImage={window.__WRAPPED_SAVES__ ? saveWithNative : undefined}
          onToneChange={(dark) => sendToNative({ type: "tone", dark })}
          onClose={() => sendToNative({ type: "close" })}
        />
      </StoryLocaleContext>
    </GTProvider>,
  );
}

void mount();
