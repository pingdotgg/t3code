import { Schema } from "effect";
import { useLayoutEffect, useRef } from "react";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useClientSettings } from "../hooks/useSettings";

export const MAX_THREAD_DURATION = 1000;
const preferences = Schema.Struct({
  enabled: Schema.Boolean,
  override: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_THREAD_DURATION })),
  ),
});

export function useThreadMotion() {
  const [value, setValue] = useLocalStorage(
    "t3code:fork-thread-motion",
    { enabled: false, override: null },
    preferences,
  );
  const inherited = useClientSettings((settings) => settings.panelAnimationDurationMs);
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const duration = value.override ?? inherited;
  return { value, setValue, duration, effective: value.enabled && !reduced ? duration : 0 };
}

export function useThreadEntrance(
  viewport: HTMLElement | null,
  key: string,
  ready: boolean,
  effective: number,
) {
  const opened = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Animate the visible DOM after the virtual list restores its scroll position.
  useLayoutEffect(() => {
    if (!ready) {
      opened.current = null;
      return;
    }
    if (!viewport || opened.current === key) return;
    opened.current = key;
    if (!effective) return;
    const bounds = viewport.getBoundingClientRect();
    const messages = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-role]"))
      .map((row) => ({ row, rect: row.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom > bounds.top && rect.top < bounds.bottom)
      .sort((a, b) => a.rect.top - b.rect.top)
      .slice(-4);
    const animations = messages.map(({ row }, index) =>
      row.animate(
        [
          { opacity: 0.23, translate: "0 17px" },
          { opacity: 1, translate: "0 0" },
        ],
        {
          duration: effective,
          delay: effective * 0.16 * index,
          easing: "cubic-bezier(.18,.86,.25,1)",
          fill: "backwards",
        },
      ),
    );
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [effective, key, ready, viewport]);
}

// A virtualized row can mount again on scroll. Consume the local send once.
let pendingSend: { id: string; at: number } | undefined;

export function markLocalSend(id: string) {
  pendingSend = { id, at: performance.now() };
}

export function animateSentBubble(node: HTMLElement | null) {
  if (!node || !pendingSend || pendingSend.id !== node.dataset.sentMessageId) return;
  const { at } = pendingSend;
  pendingSend = undefined;
  if (performance.now() - at > 2000 || !node.closest("[data-thread-motion]")) return;
  const duration = parseFloat(getComputedStyle(node).getPropertyValue("--thread-motion-duration"));
  if (!(duration > 0)) return;
  const animation = node.animate(
    [
      { opacity: 0.38, translate: "-12px 48px", scale: 0.95 },
      { opacity: 1, translate: "0 -2px", scale: 1, offset: 0.8 },
      { opacity: 1, translate: "0 0", scale: 1 },
    ],
    { duration, easing: "cubic-bezier(.18,.86,.25,1)" },
  );
  return () => animation.cancel();
}
