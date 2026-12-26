import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import { T, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { createPullRequestDiffFileContentsLoader } from "~/lib/diffFileContents";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { isCommandPaletteOpen } from "~/commandPaletteBus";

import { GuideRail } from "./GuideRail";
import { pullRequestReviewKey } from "../pullRequestReviewStore";
import { GuideStop } from "./GuideStop";
import type { ExcerptCommenting } from "./GuideExcerpt";
import {
  guideProgressKey,
  guideRunKey,
  useGuideProgress,
  useGuideRunStore,
  type GuideProgress,
} from "./guideRunStore";
import { stepTourPosition, stopFilePaths } from "@t3tools/client-runtime/review-guide-tour";
import { useGuideDiffFiles } from "./useGuideDiffFiles";

export function GuideTour({
  environmentId,
  reference,
  guide,
  banner,
  active,
  getShortcutContext,
  commenting,
  onAsk,
  onFinish,
  onOpenFile,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  guide: PullRequestReviewGuide;
  banner: ReactNode;
  active: boolean;
  getShortcutContext: () => ShortcutMatchContext;
  commenting: ExcerptCommenting | null;
  onAsk: ((stop: number, question: string) => void) | null;
  onFinish: (() => void) | null;
  onOpenFile: (path: string) => void;
}) {
  const view = useOwnerWindow();
  const key = guideProgressKey(guideRunKey(environmentId, reference), guide.headSha);
  const tour = useGuideProgress(key);
  const update = (change: (current: GuideProgress) => Partial<GuideProgress>) =>
    useGuideRunStore.getState().setProgress(key, (current) => ({ ...current, ...change(current) }));
  const [railOpen, setRailOpen] = useState(false);

  const stopCount = guide.stops.length;
  const position = Math.max(Math.min(tour.position, stopCount - 1), 0);
  const stop = guide.stops[position] ?? null;

  const wantedPaths = stop === null ? [] : stopFilePaths(stop);
  const diff = useGuideDiffFiles({
    environmentId,
    reference,
    headSha: guide.headSha,
    wantedPaths,
  });
  const getDiffFileContents = useAtomCommand(pullRequestEnvironment.diffFileContents);
  const loadDiffFiles = createPullRequestDiffFileContentsLoader(getDiffFileContents, {
    environmentId,
    reference,
    commit: null,
    cacheKey: `pull-request-guide:${key}`,
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const goTo = (next: number) => {
    const focused = view.document.activeElement;
    if (scrollRef.current?.contains(focused) && !railRef.current?.contains(focused)) {
      // Keeps focus off the unmounting stop; it is not navigation, so no workspace ring.
      scrollRef.current.focus({ preventScroll: true, focusVisible: false });
    }
    update((current) => ({
      position: next,
      seen: next > position ? new Set(current.seen).add(position) : current.seen,
    }));
    setRailOpen(false);
    scrollRef.current?.scrollTo({ top: 0 });
  };
  const step = (delta: 1 | -1) => goTo(stepTourPosition(position, delta, stopCount));

  const stepFromKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (isCommandPaletteOpen(view)) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    // A configured shortcut on this key keeps it: only the typed letter counts then.
    const bound =
      resolveShortcutCommand(event, appAtomRegistry.get(primaryServerKeybindingsAtom), {
        readContext: getShortcutContext,
      }) !== null;
    const key = bound ? event.key.toLowerCase() : surfaceShortcutKey(event);
    if (key !== "j" && key !== "k") return;
    if (isEditableFocused(event.target) || isInSideChatPane(event.target)) return;
    const floatingLayer = isElementOfAnyWindow(event.target)
      ? event.target.closest(
          '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
        )
      : null;
    if (floatingLayer !== null && !floatingLayer.contains(scrollRef.current)) return;
    event.preventDefault();
    step(key === "j" ? 1 : -1);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener for j/k tour stepping while the guide is active
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => stepFromKey(event);
    view.document.addEventListener("keydown", onKeyDown);
    return () => view.document.removeEventListener("keydown", onKeyDown);
  }, [active, view]);

  return (
    <div
      ref={scrollRef}
      tabIndex={-1}
      data-workspace-focus-default
      aria-keyshortcuts="J K"
      className="@container/guide h-full overflow-y-auto scrollbar-gutter-both outline-none"
    >
      <div className="mx-auto grid max-w-[100rem] gap-6 px-4 py-4 @min-[56rem]/guide:grid-cols-[16rem_minmax(0,1fr)] @min-[90rem]/guide:gap-8 @min-[90rem]/guide:px-6">
        <aside ref={railRef} className="sticky top-4 self-start @max-[56rem]/guide:hidden">
          <GuideRail stops={guide.stops} position={position} seen={tour.seen} onSelect={goTo} />
        </aside>
        <main className="flex min-w-0 flex-col gap-4">
          {banner}
          {diff.error !== null ? (
            <p className="text-xs text-muted-foreground">
              <T>
                The diff could not be loaded, so excerpts are missing: <Var>{diff.error}</Var>
              </T>
            </p>
          ) : null}
          {stop === null ? (
            <p className="text-sm text-muted-foreground">
              <T>This change has no files to tour.</T>
            </p>
          ) : (
            <GuideStop
              key={position}
              draftScope={`${environmentId}:guide:${pullRequestReviewKey(reference)}`}
              stop={stop}
              index={position}
              stopCount={stopCount}
              railOpen={railOpen}
              onRailOpenChange={setRailOpen}
              stopList={
                <GuideRail
                  stops={guide.stops}
                  position={position}
                  seen={tour.seen}
                  onSelect={goTo}
                />
              }
              nextTitle={guide.stops[position + 1]?.title ?? null}
              files={diff.files}
              loadDiffFiles={loadDiffFiles}
              diffLoading={diff.loading}
              commenting={commenting}
              onStep={step}
              onAsk={onAsk === null ? null : (question) => onAsk(position, question)}
              onFinish={
                onFinish === null
                  ? null
                  : () => {
                      update((current) => ({ seen: new Set(current.seen).add(position) }));
                      onFinish();
                    }
              }
              onOpenFile={onOpenFile}
            />
          )}
        </main>
      </div>
    </div>
  );
}
