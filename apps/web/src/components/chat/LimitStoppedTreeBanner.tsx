import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, part, plural, useGT } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { m, type MessageResolver } from "~/i18n/messages";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDelegatedUnderParent, useThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { indexSidebarSubagents } from "../sidebar/subagentIndex.logic";
import { InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  limitStoppedDescendants,
  limitTreeArmCommand,
  type LimitStoppedThread,
  type LimitStoppedTree,
} from "./limitStoppedTree.logic";

/** Spaces the arms out so a whole tree does not hit the provider in one burst. */
const RESUME_STAGGER_MS = 1000;

type Arm = (entry: LimitStoppedThread) => Promise<void>;

interface Progress {
  readonly queued: number;
  readonly failed: number;
  readonly total: number;
  readonly running: boolean;
  readonly cancelled: boolean;
}

/**
 * A notice on a thread whose subagents or delegated tasks a usage limit stopped. Resume all
 * arms each ready thread's limit recovery, as the single-thread "Resume now" does, and the
 * server's recovery worker sends the continue message.
 */
export function limitStoppedTreeBannerItem(
  props: {
    readonly rootKey: string;
    readonly tree: LimitStoppedTree;
    readonly timestampFormat: TimestampFormat;
    readonly arm: Arm;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const { tree, timestampFormat } = props;
  if (tree.stopped.length === 0) return null;
  const count = (state: LimitStoppedThread["state"]) =>
    tree.stopped.filter((entry) => entry.state === state).length;
  const nextReset =
    tree.nextResumableAt === null
      ? null
      : formatUpcomingTimestamp(
          tree.nextResumableAt,
          timestampFormat,
          undefined,
          undefined,
          resolve,
        );
  const parts = [
    count("waiting") > 0
      ? nextReset === null
        ? resolve(msg`${{ count: count("waiting") }} more can resume later`)
        : resolve(msg`${{ count: count("waiting") }} more can resume after ${{ time: nextReset }}`)
      : null,
    count("scheduled") > 0 ? resolve(msg`${{ count: count("scheduled") }} queued to resume`) : null,
    count("manual") > 0 ? resolve(msg`${{ count: count("manual") }} need a manual retry`) : null,
  ].filter((part) => part !== null);
  return {
    id: `limit-stopped-tree:${props.rootKey}`,
    variant: "warning",
    group: "environment",
    icon: <GaugeIcon />,
    title: resolve(
      msg`${plural({ count: tree.stopped.length }, { one: part`${{ count: tree.stopped.length }} thread stopped by usage limit`, other: part`${{ count: tree.stopped.length }} threads stopped by usage limit` })}`,
    ),
    ...(parts.length > 0 ? { description: parts.join(" · ") } : {}),
    actions: (
      <ResumeAllControl
        key={props.rootKey}
        ready={tree.ready}
        nextReset={nextReset}
        arm={props.arm}
      />
    ),
  };
}

function waitUnlessCancelled(ms: number, onCancel: (wake: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    onCancel(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function ResumeAllControl(props: {
  readonly ready: ReadonlyArray<LimitStoppedThread>;
  readonly nextReset: string | null;
  readonly arm: Arm;
}) {
  const gt = useGT();
  const statusId = useId();
  const [progress, setProgress] = useState<Progress | null>(null);
  // Refs, not state: a second click in the same tick must see the run already started.
  const running = useRef(false);
  const cancel = useRef<{ cancelled: boolean; wake: () => void } | null>(null);

  async function resumeAll() {
    if (running.current || props.ready.length === 0) return;
    running.current = true;
    const targets = [...props.ready];
    const control = { cancelled: false, wake: () => {} };
    cancel.current = control;
    let queued = 0;
    let failed = 0;
    const report = (done: boolean) =>
      setProgress({
        queued,
        failed,
        total: targets.length,
        running: !done,
        cancelled: control.cancelled,
      });
    report(false);
    for (const [index, entry] of targets.entries()) {
      if (index > 0) {
        await waitUnlessCancelled(RESUME_STAGGER_MS, (wake) => {
          control.wake = wake;
        });
      }
      if (control.cancelled) break;
      try {
        await props.arm(entry);
        queued += 1;
      } catch (cause) {
        failed += 1;
        toastManager.add({
          type: "error",
          title: m(msg`Could not resume ${{ title: entry.thread.title }}`),
          description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
        });
      }
      report(false);
    }
    report(true);
    cancel.current = null;
    running.current = false;
  }

  function stop() {
    const control = cancel.current;
    if (control === null) return;
    control.cancelled = true;
    control.wake();
  }

  const status = (() => {
    if (progress === null) {
      return props.ready.length === 0
        ? props.nextReset === null
          ? gt`Nothing to resume yet`
          : gt`Available after ${{ time: props.nextReset }}`
        : null;
    }
    const { queued, failed, total } = progress;
    if (progress.running) return gt`Queued ${{ queued }} of ${{ total }}`;
    if (progress.cancelled) {
      return gt`Stopped after ${{ queued }} of ${{ total }}; those still resume`;
    }
    return failed > 0
      ? gt`Queued ${{ queued }} of ${{ total }}; ${{ failed }} failed`
      : gt`Queued ${{ queued }} of ${{ total }}`;
  })();

  const busy = progress?.running === true;
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
      {/* Cancel sits beside Resume all, so a double click cannot land on it. */}
      <InlineButton
        touchTarget="padded"
        aria-disabled={busy || props.ready.length === 0 || undefined}
        aria-describedby={statusId}
        onClick={() => void resumeAll()}
      >
        {props.ready.length > 0 && !busy
          ? gt`Resume all (${{ count: props.ready.length }})`
          : gt`Resume all`}
      </InlineButton>
      {busy ? (
        <InlineButton touchTarget="padded" onClick={stop}>
          {gt`Cancel`}
        </InlineButton>
      ) : null}
      <span id={statusId} aria-live="polite" className="text-muted-foreground text-xs">
        {status}
      </span>
    </span>
  );
}

export function useLimitStoppedTreeBannerItem(
  root: EnvironmentThreadShell | null,
  rootKey: string,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const threads = useThreadShells(root !== null);
  const delegatedUnderParent = useDelegatedUnderParent();
  const nowMinute = useNowMinute();
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  if (root === null) return null;
  const { childrenByParent } = indexSidebarSubagents(threads, delegatedUnderParent);
  // The minute tick re-renders across a reset; a reset counts as passed from its next minute.
  const nowMs = Date.parse(`${nowMinute}Z`);
  const tree = limitStoppedDescendants(root, childrenByParent, nowMs);
  const arm: Arm = async (entry) => {
    const command = limitTreeArmCommand(entry);
    if (command === null) throw new Error(m(msg("No reset time was reported.")));
    const result = await updateMetadata(command);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  };
  return limitStoppedTreeBannerItem({ rootKey, tree, timestampFormat, arm }, resolve);
}
