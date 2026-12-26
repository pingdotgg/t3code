import { X } from "lucide-react";
import { createElement, useCallback, useEffect, useRef, useState } from "react";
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
const DEFAULT_PANEL_WIDTH = 400;
const MIN_PANEL_WIDTH = 360;
const MAX_PANEL_WIDTH = 640;

export function SocialDockPanel({ app, pauseTrigger, onClose }: SocialDockPanelProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const lastPauseTriggerRef = useRef(pauseTrigger);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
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

  const handleResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = panelWidth;
      setIsResizing(true);

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const delta = startX - moveEvent.clientX;
        const maxAllowed = Math.min(MAX_PANEL_WIDTH, Math.floor(window.innerWidth * 0.65));
        const nextWidth = Math.max(MIN_PANEL_WIDTH, Math.min(maxAllowed, startWidth + delta));
        setPanelWidth(nextWidth);
      };

      const handlePointerUp = () => {
        setIsResizing(false);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
    },
    [panelWidth],
  );

  const AppIcon = app.Icon;

  return (
    <aside
      aria-label={`${app.label} side dock`}
      style={{ width: `${panelWidth}px` }}
      className="glass-backdrop fixed top-1/2 right-3 z-[45] flex h-[min(78vh,740px)] max-w-[92vw] -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border/70 bg-card/95 shadow-2xl ring-1 ring-black/10 transition-[opacity,transform] duration-300 ease-[var(--ease-drawer)] dark:ring-white/10"
      onPointerDown={unmute}
    >
      {/* Left-edge sideways resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side dock"
        onPointerDown={handleResizeStart}
        className="group absolute top-0 bottom-0 left-0 z-10 flex w-2 cursor-ew-resize items-center justify-center"
      >
        <div className="h-10 w-[3px] rounded-full bg-border/0 transition-colors group-hover:bg-foreground/30" />
      </div>

      <header className="flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-card/95 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <AppIcon className="h-3.5 w-3.5 shrink-0 text-foreground/90" />
          <span className="truncate text-xs font-medium tracking-tight text-foreground">
            {app.label}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={`Close ${app.label}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      <div className="relative min-h-0 flex-1 bg-background">
        {isResizing ? <div className="absolute inset-0 z-20 cursor-ew-resize" /> : null}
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
            allowpopups: "true",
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
