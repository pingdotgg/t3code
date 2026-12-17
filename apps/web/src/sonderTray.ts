import {
  SONDER_DIAMOND_HALF_DIAGONAL,
  SONDER_SMALL_SQUARES,
  shellMarkState,
} from "./components/sonder/sonderMark.logic";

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

const DIM_ALPHA = 0.3;
const NEEDS_YOU = "#f5a524";

/** White squares on transparent; the desktop host darkens them for a light taskbar. */
export function drawTrayImage(state: TrayMarkState, size: 16 | 32): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const scale = size / 100;
  context.scale(scale, scale);
  context.fillStyle = "white";
  SONDER_SMALL_SQUARES.forEach(({ x, y, size: side }, index) => {
    context.globalAlpha = index < state.lit ? 1 : DIM_ALPHA;
    context.fillRect(x, y, side, side);
  });
  const half = SONDER_DIAMOND_HALF_DIAGONAL.small;
  context.globalAlpha = state.diamond ? 1 : DIM_ALPHA;
  context.fillStyle = state.diamond ? NEEDS_YOU : "white";
  context.beginPath();
  context.moveTo(50, 50 - half);
  context.lineTo(50 + half, 50);
  context.lineTo(50, 50 + half);
  context.lineTo(50 - half, 50);
  context.closePath();
  context.fill();
  return canvas.toDataURL("image/png");
}

let sent: TrayMarkState | null = null;

/** Sends the tray image to the desktop host, only when the lit squares or diamond change. */
export function syncTrayMark(state: TrayMarkState) {
  const bridge = window.desktopBridge;
  if (!bridge || bridge.getClientPlatform() !== "win32") return;
  if (sent && sent.lit === state.lit && sent.diamond === state.diamond) return;
  const image = drawTrayImage(state, 32);
  if (!image) return;
  sent = state;
  void bridge.setTrayImage({ image }).catch(() => undefined);
}
