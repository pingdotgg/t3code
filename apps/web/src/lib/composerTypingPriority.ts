let lastComposerKeystrokeAtMs = Number.NEGATIVE_INFINITY;

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function noteComposerKeystroke(): void {
  lastComposerKeystrokeAtMs = nowMs();
}

export function msSinceLastComposerKeystroke(): number {
  return nowMs() - lastComposerKeystrokeAtMs;
}
