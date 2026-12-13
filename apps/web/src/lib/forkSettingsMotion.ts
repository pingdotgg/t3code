import { useLayoutEffect, useRef, useState } from "react";
import { useThreadMotion } from "./forkThreadMotion";

export function useSettingsMotion(pathname: string) {
  const [node, root] = useState<HTMLDivElement | null>(null);
  const previous = useRef<{ path: string; index: number } | null>(null);
  const { value, effective } = useThreadMotion();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Animate the rendered settings route, including keyboard and history navigation.
  useLayoutEffect(() => {
    if (!node) return;
    if (!effective) {
      previous.current = { path: pathname, index: -1 };
      return;
    }
    const before = previous.current;
    const links = Array.from(node.querySelectorAll<HTMLElement>("[data-settings-section]"));
    const index = links.findIndex((link) => link.getAttribute("aria-current") === "page");
    previous.current = { path: pathname, index };
    if (before?.path === pathname) return;
    const animations: Animation[] = [];
    const enter = (element: HTMLElement, x: number, y: number, delay: number) => {
      animations.push(
        element.animate(
          [
            { opacity: 0.16, translate: `${x}px ${y}px` },
            { opacity: 1, translate: "0 0" },
          ],
          {
            duration: effective * 0.8,
            delay: effective * delay,
            easing: "cubic-bezier(.18,.86,.25,1)",
            fill: "backwards",
          },
        ),
      );
    };
    if (!before) {
      links.slice(0, 8).forEach((link, i) => enter(link, -16, 0, 0.1 + i * 0.055));
      const sections = node.querySelectorAll<HTMLElement>("[data-settings-page-scroll] section");
      const groups =
        sections.length > 1
          ? sections
          : node.querySelectorAll<HTMLElement>('[data-slot="settings-row"]');
      Array.from(groups)
        .slice(0, 5)
        .forEach((group, i) => enter(group, 0, 18, 0.14 + i * 0.11));
    } else {
      const target = links[index]?.parentElement;
      const source = links[before.index]?.parentElement;
      if (source && target && target !== source) {
        const offset = source.getBoundingClientRect().top - target.getBoundingClientRect().top;
        animations.push(
          target.animate(
            [
              { translate: `0 ${offset}px`, opacity: 0.9 },
              { translate: "0 0", opacity: 0 },
            ],
            {
              pseudoElement: "::before",
              duration: effective * 0.8,
              easing: "cubic-bezier(.18,.86,.25,1)",
            },
          ),
        );
      }
      const content = node.querySelector<HTMLElement>("[data-settings-motion-content]");
      if (content) enter(content, 0, index < before.index ? -24 : 24, 0);
    }
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [node, pathname, effective]);

  return { root, duration: value.enabled ? effective : undefined };
}
