import { X } from "lucide-react";
import { type ElementType, useCallback, useEffect, useRef, useState } from "react";
import type { SocialDockApp } from "./socialDockApps";

const WebviewElement = "webview" as unknown as ElementType;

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
const DEFAULT_PANEL_HEIGHT = 680;
const MIN_PANEL_HEIGHT = 420;

export function SocialDockPanel({ app, pauseTrigger, onClose }: SocialDockPanelProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const lastPauseTriggerRef = useRef(pauseTrigger);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [panelHeight, setPanelHeight] = useState(() =>
    typeof window !== "undefined"
      ? Math.min(DEFAULT_PANEL_HEIGHT, Math.floor(window.innerHeight * 0.78))
      : DEFAULT_PANEL_HEIGHT,
  );
  const [resizeAxis, setResizeAxis] = useState<"x" | "y" | null>(null);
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

  // Unmute and attach close listener when switching apps.
  useEffect(() => {
    unmute();
    const view = webviewRef.current;
    if (!view) return;
    view.addEventListener("close", onClose);
    return () => {
      view.removeEventListener("close", onClose);
    };
  }, [app.id, unmute, onClose]);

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
    (edge: "left" | "top" | "bottom") => (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startY = event.clientY;
      const startWidth = panelWidth;
      const startHeight = panelHeight;
      setResizeAxis(edge === "left" ? "x" : "y");

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (edge === "left") {
          const delta = startX - moveEvent.clientX;
          const maxAllowed = Math.min(MAX_PANEL_WIDTH, Math.floor(window.innerWidth * 0.65));
          setPanelWidth(Math.max(MIN_PANEL_WIDTH, Math.min(maxAllowed, startWidth + delta)));
        } else {
          const deltaY = edge === "top" ? startY - moveEvent.clientY : moveEvent.clientY - startY;
          const maxAllowed = Math.floor(window.innerHeight * 0.92);
          setPanelHeight(
            Math.max(MIN_PANEL_HEIGHT, Math.min(maxAllowed, startHeight + deltaY * 2)),
          );
        }
      };

      const handlePointerUp = () => {
        setResizeAxis(null);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
    },
    [panelWidth, panelHeight],
  );

  const AppIcon = app.Icon;

  return (
    <aside
      aria-label={`${app.label} side dock`}
      style={{ width: `${panelWidth}px`, height: `${panelHeight}px` }}
      className="glass-backdrop fixed top-1/2 right-3 z-[45] flex max-h-[92vh] max-w-[92vw] -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border/70 bg-card/95 shadow-2xl ring-1 ring-black/10 transition-[opacity,transform] duration-300 ease-[var(--ease-drawer)] dark:ring-white/10"
      onPointerDown={unmute}
    >
      {/* Left-edge sideways resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side dock width"
        onPointerDown={handleResizeStart("left")}
        className="group absolute top-2 bottom-2 left-0 z-10 flex w-2 cursor-ew-resize items-center justify-center"
      >
        <div className="h-10 w-[3px] rounded-full bg-border/0 transition-colors group-hover:bg-foreground/30" />
      </div>

      {/* Top-edge vertical resize handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize side dock top"
        onPointerDown={handleResizeStart("top")}
        className="group absolute top-0 right-2 left-2 z-10 flex h-2 cursor-ns-resize items-center justify-center"
      >
        <div className="h-[3px] w-10 rounded-full bg-border/0 transition-colors group-hover:bg-foreground/30" />
      </div>

      {/* Bottom-edge vertical resize handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize side dock bottom"
        onPointerDown={handleResizeStart("bottom")}
        className="group absolute right-2 bottom-0 left-2 z-10 flex h-2 cursor-ns-resize items-center justify-center"
      >
        <div className="h-[3px] w-10 rounded-full bg-border/0 transition-colors group-hover:bg-foreground/30" />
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
        {resizeAxis ? (
          <div
            className={`absolute inset-0 z-20 ${resizeAxis === "x" ? "cursor-ew-resize" : "cursor-ns-resize"}`}
          />
        ) : null}
        {isElectron ? (
          <WebviewElement
            key={app.id}
            ref={webviewRef}
            src={app.url}
            partition="persist:social-dock"
            className="h-full w-full"
          />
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
