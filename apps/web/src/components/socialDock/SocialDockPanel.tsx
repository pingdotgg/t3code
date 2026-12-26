import { X } from "lucide-react";
import { createElement, useCallback, useEffect, useRef } from "react";
import type { SocialDockApp } from "./socialDockApps";

interface ElectronWebviewElement extends HTMLElement {
  setAudioMuted: (muted: boolean) => void;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
}

export interface SocialDockPanelProps {
  readonly app: SocialDockApp;
  readonly pauseTrigger: number;
  readonly onClose: () => void;
}

const PAUSE_MEDIA_SCRIPT = "document.querySelectorAll('video,audio').forEach(e=>e.pause())";

export function SocialDockPanel({ app, pauseTrigger, onClose }: SocialDockPanelProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const lastPauseTriggerRef = useRef(pauseTrigger);
  const isElectron = typeof window !== "undefined" && Boolean(window.desktopBridge);

  const unmute = useCallback(() => {
    const view = webviewRef.current;
    if (!view) return;
    try {
      view.setAudioMuted(false);
    } catch {
      // Ignore if the webview is not yet attached.
    }
  }, []);

  // Unmute when switching to a different app.
  useEffect(() => {
    unmute();
  }, [app.id, unmute]);

  // Mute and pause embedded media when an agent finishes working.
  useEffect(() => {
    if (pauseTrigger === lastPauseTriggerRef.current) return;
    lastPauseTriggerRef.current = pauseTrigger;
    const view = webviewRef.current;
    if (!view) return;
    try {
      view.setAudioMuted(true);
    } catch {
      // Ignore if webview cannot be muted yet.
    }
    try {
      void view.executeJavaScript(PAUSE_MEDIA_SCRIPT).catch(() => undefined);
    } catch {
      // Ignore if webview is not ready for JS execution.
    }
  }, [pauseTrigger]);

  const AppIcon = app.Icon;

  return (
    <aside
      aria-label={`${app.label} side dock`}
      className="glass-backdrop fixed top-12 right-3 bottom-3 z-[45] flex w-[390px] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl transition-transform duration-300 ease-[var(--ease-drawer)]"
      onPointerDown={unmute}
    >
      <header className="flex shrink-0 items-center justify-between border-b border-border px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <AppIcon className="h-4 w-4 shrink-0 text-foreground" />
          <span className="truncate text-sm font-medium text-foreground">{app.label}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={`Close ${app.label}`}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="relative min-h-0 flex-1 bg-background">
        {isElectron ? (
          createElement("webview", {
            key: app.id,
            ref: (node: ElectronWebviewElement | null) => {
              webviewRef.current?.removeEventListener("close", onClose);
              webviewRef.current = node;
              node?.addEventListener("close", onClose);
            },
            src: app.url,
            partition: "persist:social-dock",
            className: "h-full w-full",
          })
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <AppIcon className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">Desktop app required</p>
            <p className="text-xs text-muted-foreground">
              The embedded Side Dock requires the T3 Code desktop app.
            </p>
          </div>
        )}
      </div>
    </aside>
  );
}
