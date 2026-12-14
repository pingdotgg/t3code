import type { ChatAsciiMatrixPattern } from "@t3tools/contracts/settings";
import { useEffect, useRef } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import {
  type AsciiMatrixMode,
  type AsciiMatrixSession,
  createAsciiMatrixSession,
  renderHorizonAuraCanvas,
  resolveAsciiThemeInk,
} from "./chatAsciiMatrix";
import { useChatWallpaper } from "./chatWallpaperStore";

const INTERACTIVE_TARGET_SELECTOR =
  'button, a, input, textarea, select, option, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="textbox"], [contenteditable="true"], pre, code';

interface BackdropController {
  updateConfig: (config: {
    readonly pattern: ChatAsciiMatrixPattern;
    readonly text: string;
    readonly opacity: number;
    readonly mode: AsciiMatrixMode;
  }) => void;
  pulse: () => void;
}

function shouldIgnorePointerTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_TARGET_SELECTOR));
}

function findPointerHost(start: HTMLElement | null, win: Window | null): HTMLElement | null {
  if (!win) return start;
  let cursor = start;
  while (cursor) {
    if (win.getComputedStyle(cursor).pointerEvents !== "none") {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return start;
}

export function AsciiMatrixCanvas(props: {
  readonly pattern: ChatAsciiMatrixPattern;
  readonly text: string;
  readonly opacity: number;
  readonly mode: AsciiMatrixMode;
  readonly interactive?: boolean;
  readonly pulseNonce?: number;
  readonly className?: string;
}) {
  const { pattern, text, opacity, mode, interactive = false, pulseNonce, className } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const horizonCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const glyphCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<BackdropController | null>(null);
  const latestConfigRef = useRef({ pattern, text, opacity, mode });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes WebGL/2D canvases, resize observer, theme mutations, and click-woken wave loop with DOM lifecycle.
  useEffect(() => {
    const container = containerRef.current;
    const horizonCanvas = horizonCanvasRef.current;
    const glyphCanvas = glyphCanvasRef.current;
    if (!container || !horizonCanvas || !glyphCanvas) return;

    const doc = glyphCanvas.ownerDocument;
    const win = doc.defaultView;
    const initial = latestConfigRef.current;
    const session: AsciiMatrixSession = createAsciiMatrixSession({
      canvas: glyphCanvas,
      pattern: initial.pattern,
      text: initial.text,
      opacity: initial.opacity,
      mode: initial.mode,
    });

    let rafId = 0;
    let lastTickMs = 0;
    let width = 0;
    let height = 0;

    const drawHorizon = () => {
      if (width <= 0 || height <= 0) return;
      const cfg = latestConfigRef.current;
      const theme = resolveAsciiThemeInk(glyphCanvas);
      renderHorizonAuraCanvas({
        canvas: horizonCanvas,
        width,
        height,
        pattern: cfg.pattern,
        opacity: cfg.opacity,
        mode: cfg.mode,
        isDark: theme.isDark,
      });
    };

    const stopLoop = () => {
      if (rafId !== 0 && win) {
        win.cancelAnimationFrame(rafId);
      }
      rafId = 0;
      lastTickMs = 0;
    };

    const ensureLoop = () => {
      if (!win || rafId !== 0 || doc.visibilityState === "hidden" || !session.isBusy()) {
        return;
      }
      const tick = (nowMs: number) => {
        if (doc.visibilityState === "hidden") {
          rafId = 0;
          lastTickMs = 0;
          return;
        }
        const dt = lastTickMs > 0 ? (nowMs - lastTickMs) / 1000 : 1 / 60;
        lastTickMs = nowMs;
        const stillBusy = session.step(dt);
        session.draw();
        if (stillBusy && session.isBusy()) {
          rafId = win.requestAnimationFrame(tick);
        } else {
          rafId = 0;
          lastTickMs = 0;
        }
      };
      rafId = win.requestAnimationFrame(tick);
    };

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      const nextW = Math.max(0, Math.floor(rect.width));
      const nextH = Math.max(0, Math.floor(rect.height));
      if (nextW === width && nextH === height) return;
      width = nextW;
      height = nextH;
      drawHorizon();
      session.resize(width, height);
      if (session.isBusy()) ensureLoop();
    };

    controllerRef.current = {
      updateConfig: (next) => {
        latestConfigRef.current = next;
        drawHorizon();
        session.updateConfig(next);
        if (session.isBusy()) ensureLoop();
      },
      pulse: () => {
        if (win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
          return;
        }
        session.disturbRelative(0.62, 0.44);
        ensureLoop();
      },
    };

    syncSize();
    const stopResize = observeResize(container, syncSize);

    const handleThemeChange = () => {
      drawHorizon();
      session.refreshTheme();
    };

    const themeObserver = new MutationObserver(handleThemeChange);
    themeObserver.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });

    const colorSchemeQuery = win?.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
    colorSchemeQuery?.addEventListener("change", handleThemeChange);

    const handleVisibilityChange = () => {
      if (doc.visibilityState === "hidden") {
        stopLoop();
      } else if (session.isBusy()) {
        ensureLoop();
      }
    };
    doc.addEventListener("visibilitychange", handleVisibilityChange);

    const host = interactive ? findPointerHost(container.parentElement, win) : null;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.button > 0 || shouldIgnorePointerTarget(event.target)) {
        return;
      }
      if (win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
        return;
      }
      const rect = container.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
        return;
      }
      session.disturbAtPixel(x, y);
      ensureLoop();
    };
    host?.addEventListener("pointerdown", handlePointerDown, { passive: true });

    return () => {
      controllerRef.current = null;
      stopLoop();
      stopResize();
      themeObserver.disconnect();
      colorSchemeQuery?.removeEventListener("change", handleThemeChange);
      doc.removeEventListener("visibilitychange", handleVisibilityChange);
      host?.removeEventListener("pointerdown", handlePointerDown);
      session.dispose();
    };
  }, [interactive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Updates live pattern, text, opacity, and mode uniforms without tearing down the WebGL2 session.
  useEffect(() => {
    const next = { pattern, text, opacity, mode };
    latestConfigRef.current = next;
    controllerRef.current?.updateConfig(next);
  }, [pattern, text, opacity, mode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Launches a single ripple pulse when a Settings card swatch is clicked.
  useEffect(() => {
    if (pulseNonce !== undefined && pulseNonce > 0) {
      controllerRef.current?.pulse();
    }
  }, [pulseNonce]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={className ?? "pointer-events-none absolute inset-0 overflow-hidden select-none"}
    >
      <canvas
        ref={horizonCanvasRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
      <canvas
        ref={glyphCanvasRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
    </div>
  );
}

export function WallpaperImage({
  src,
  opacity,
  blur,
}: {
  readonly src: string;
  readonly opacity: number;
  readonly blur: number;
}) {
  // Overscan the blur kernel even in a narrow pane so the edges stay filled.
  const bleed = blur * 2;
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      draggable={false}
      className="pointer-events-none absolute max-w-none object-cover object-center"
      style={{
        inset: -bleed,
        width: `calc(100% + ${bleed * 2}px)`,
        height: `calc(100% + ${bleed * 2}px)`,
        opacity: opacity / 100,
        filter: blur > 0 ? `blur(${blur}px)` : undefined,
      }}
    />
  );
}

function ChatWallpaperLayer({
  wallpaperId,
  opacity,
  blur,
  mode,
}: {
  readonly wallpaperId: string;
  readonly opacity: number;
  readonly blur: number;
  readonly mode: AsciiMatrixMode;
}) {
  const wallpaper = useChatWallpaper(wallpaperId);
  if (!wallpaper.objectUrl) {
    return null;
  }

  const scrimCenter =
    mode === "conversation" && opacity > 30 ? Math.round((opacity - 30) * 0.45) : 0;
  const scrimEdge = mode === "conversation" && opacity > 50 ? Math.round((opacity - 50) * 0.25) : 0;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none forced-colors:hidden"
    >
      <WallpaperImage src={wallpaper.objectUrl} opacity={opacity} blur={blur} />
      {scrimCenter > 0 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background: `radial-gradient(ellipse 68% 85% at 50% 48%, color-mix(in srgb, var(--background) ${scrimCenter}%, transparent) 0%, color-mix(in srgb, var(--background) ${scrimEdge}%, transparent) 100%)`,
          }}
        />
      ) : null}
    </div>
  );
}

export function ChatAsciiBackdrop({ draft }: { readonly draft: boolean }) {
  const background = useClientSettings((settings) => settings.chatAsciiBackground);
  if (!background.enabled) {
    return null;
  }

  const mode: AsciiMatrixMode = draft ? "draft" : "conversation";
  if (background.pattern === "image") {
    return (
      <ChatWallpaperLayer
        wallpaperId={background.wallpaperId}
        opacity={background.wallpaperOpacity}
        blur={background.wallpaperBlur}
        mode={mode}
      />
    );
  }

  return (
    <AsciiMatrixCanvas
      interactive
      mode={mode}
      pattern={background.pattern}
      text={background.text}
      opacity={background.opacity}
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    />
  );
}
