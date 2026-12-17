import type { EnvironmentId, ThreadToolOverrides } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { Thread } from "../../types";
import { MenuCheckboxItem, Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { ComposerControl } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { chipsThatFit, threadHasUnfinishedWork } from "./composerToolChips.logic";

const CHIP_GAP_PX = 4;

/**
 * The project's own skills as per-thread switches under the composer. Chips that don't fit the
 * width go behind a "+N" menu rather than being clipped. Mount it only when there are skills.
 */
export function ComposerToolChips({
  environmentId,
  thread,
  projectSkills,
  size,
}: {
  environmentId: EnvironmentId;
  thread: Thread;
  projectSkills: ReadonlyArray<string>;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const m = useMessages();
  const setToolOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  const composerFloatingLayerProps = useComposerMenuProps();
  const [shown, setShown] = useState(Number.POSITIVE_INFINITY);
  const containerRef = useRef<HTMLDivElement>(null);
  // The server rejects a skill change while any run or request is open, not only while working.
  const blocked = threadHasUnfinishedWork(thread);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the container, its chips and their text to measure how many fit
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const measure = () => {
      const widths = [...container.querySelectorAll<HTMLElement>("[data-tool-chip]")].map(
        (chip) => chip.getBoundingClientRect().width,
      );
      const moreWidth =
        container.querySelector<HTMLElement>("[data-tool-chips-more]")?.getBoundingClientRect()
          .width ?? 0;
      const next = chipsThatFit({
        widths,
        moreWidth,
        available: container.clientWidth,
        gap: CHIP_GAP_PX,
      });
      setShown((current) => (current === next ? current : next));
    };
    let stopObserving = () => {};
    const observe = () => {
      stopObserving();
      stopObserving = observeResize(
        [container, ...container.querySelectorAll<HTMLElement>("[data-tool-chip]")],
        measure,
      );
      measure();
    };
    observe();
    const mutations = new MutationObserver(observe);
    mutations.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      stopObserving();
      mutations.disconnect();
    };
  }, []);

  const overrides: ThreadToolOverrides = thread.source.toolOverrides ?? {};
  const isOn = (name: string) => overrides.skills?.[name] !== false;
  const toggle = async (name: string) => {
    const result = await setToolOverrides({
      environmentId,
      input: {
        threadId: thread.id,
        toolOverrides: { ...overrides, skills: { ...overrides.skills, [name]: !isOn(name) } },
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't switch ${{ name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  const hidden = projectSkills.slice(Math.min(shown, projectSkills.length));
  return (
    <div
      ref={containerRef}
      data-composer-tool-chips
      className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
    >
      {projectSkills.map((name, index) => {
        const on = isOn(name);
        const out = index >= shown;
        return (
          <button
            key={name}
            type="button"
            data-tool-chip
            aria-pressed={on}
            disabled={blocked}
            aria-label={
              blocked ? gt`${{ name }}: skills can switch once this turn finishes` : undefined
            }
            // Out of the flow but still laid out, so its width stays measurable for when it fits again.
            {...(out ? { inert: true, tabIndex: -1, "aria-hidden": true } : {})}
            onClick={() => void toggle(name)}
            className={cn(
              "shrink-0 rounded-md border px-1.5 py-0.5 disabled:opacity-50",
              on
                ? "border-border text-foreground"
                : "border-dashed border-border/60 text-muted-foreground line-through",
              size === "xs" ? "text-xs" : "text-sm",
              out && "pointer-events-none invisible absolute",
            )}
          >
            {name}
          </button>
        );
      })}
      <Menu>
        <MenuTrigger
          render={
            <ComposerControl
              size={size}
              data-tool-chips-more
              aria-label={gt`${{ count: Math.max(hidden.length, 1) }} more skills`}
              {...(hidden.length === 0 ? { inert: true, tabIndex: -1, "aria-hidden": true } : {})}
              className={cn(
                "shrink-0 tabular-nums",
                hidden.length === 0 && "pointer-events-none invisible absolute",
              )}
            />
          }
        >
          {`+${Math.max(hidden.length, 1)}`}
        </MenuTrigger>
        <MenuPopup align="end" side="top" {...composerFloatingLayerProps}>
          {hidden.map((name) => (
            <MenuCheckboxItem
              key={name}
              checked={isOn(name)}
              disabled={blocked}
              onCheckedChange={() => void toggle(name)}
            >
              {name}
            </MenuCheckboxItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}
