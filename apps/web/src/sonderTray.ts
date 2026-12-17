import { shellMarkState } from "./components/sonder/sonderMark.logic";
import { BISCUIT_PATH, BISCUIT_PROMPT_PATH } from "./components/T3Wordmark";

export type TrayMarkState = { lit: number; diamond: boolean };

type TrayShell = Parameters<typeof shellMarkState>[0] & { archivedAt?: string | null };

export function trayMarkState(shells: Iterable<TrayShell>): TrayMarkState {
  let running = 0;
  let diamond = false;
  for (const shell of shells) {
    if (shell.archivedAt) continue;
    const mark = shellMarkState(shell);
    if (mark.pulse) running += 1;
    if (mark.diamond === "on") diamond = true;
  }
  return { lit: Math.min(8, running), diamond };
}

const RUNNING = "#3fb950";
const NEEDS_YOU = "#f5a524";

/**
 * The white biscuit with its prompt cut out, plus a status dot: green while agents run, amber when
 * one needs you. Cuts stay transparent so the host's light-taskbar recolor only darkens the biscuit.
 */
function drawTrayImage(state: TrayMarkState, size: 16 | 32): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.scale(size / 100, size / 100);
  context.fillStyle = "white";
  const biscuit = new Path2D(BISCUIT_PATH);
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- CanvasRenderingContext2D.fill, not Array.fill
  context.fill(biscuit);
  context.globalCompositeOperation = "destination-out";
  context.lineWidth = 9;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.stroke(new Path2D(BISCUIT_PROMPT_PATH));
  context.beginPath();
  context.arc(80, 80, 24, 0, Math.PI * 2);
  context.fill();
  context.globalCompositeOperation = "source-over";
  context.fillStyle = state.diamond ? NEEDS_YOU : RUNNING;
  context.beginPath();
  context.arc(80, 80, 17, 0, Math.PI * 2);
  context.fill();
  return canvas.toDataURL("image/png");
}

export function trayLightsEnabled() {
  return window.desktopBridge?.getClientPlatform() === "win32";
}

const sameState = (a: TrayMarkState | null, b: TrayMarkState) =>
  a !== null && a.lit === b.lit && a.diamond === b.diamond;

let requested: TrayMarkState | null = null;

/** Forget what the host shows, so the next state is sent again. */
export function resetTrayMark() {
  requested = null;
}

/** Sends the tray image to the desktop host, only when the lit squares or diamond change. Idle sends `null` so the host restores the app icon. */
export function syncTrayMark(state: TrayMarkState) {
  const bridge = window.desktopBridge;
  if (!bridge || !trayLightsEnabled() || sameState(requested, state)) return;
  const idle = state.lit === 0 && !state.diamond;
  const image = idle ? null : drawTrayImage(state, 32);
  if (!idle && !image) return;
  requested = state;
  // A failed send is forgotten, so the next change retries it.
  void bridge.setTrayImage({ image }).catch(() => {
    if (requested === state) requested = null;
  });
}
