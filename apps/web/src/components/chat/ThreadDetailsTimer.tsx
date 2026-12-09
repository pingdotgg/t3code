import type { EnvironmentId, ThreadId, ThreadTimerMutateInput } from "@t3tools/contracts";
import { secondTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { TimerIcon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "~/hooks/useDeadline";
import { tickTextContent } from "~/lib/tickTextContent";
import { useEnvironmentQuery } from "~/state/query";
import { useThreadTimerSetupStore } from "./threadTimerSetupStore";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { stackedThreadToast, toastManager } from "../ui/toast";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Wall-clock countdown text: `3:48`, `10:00`, or `1:05:00` at an hour or more. */
function formatClockSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${minutes}:${pad2(seconds)}`;
}

const QUICK_PRESET_SECONDS = [300, 600, 900, 1800] as const;

function TimerSetupPanel({
  busy,
  submitLabel,
  onStart,
  onCancel,
}: {
  readonly busy: boolean;
  readonly submitLabel: string;
  readonly onStart: (budgetSeconds: number, label: string | null) => void;
  readonly onCancel: (() => void) | null;
}) {
  const gt = useGT();
  const [minutes, setMinutes] = useState(10);
  const [label, setLabel] = useState("");
  const trimmedLabel = label.trim();
  const startWith = (budgetSeconds: number) => {
    if (busy) return;
    onStart(budgetSeconds, trimmedLabel.length > 0 ? trimmedLabel : null);
  };
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div
        className="flex items-stretch overflow-hidden rounded-md border border-input"
        role="group"
        aria-label={gt`Quick presets`}
      >
        {QUICK_PRESET_SECONDS.map((seconds, index) => (
          <button
            key={seconds}
            type="button"
            disabled={busy}
            className={`flex-1 cursor-pointer px-2 py-1 text-center text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64 ${
              index > 0 ? "border-input border-l" : ""
            }`}
            onClick={() => startWith(seconds)}
          >
            {seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds / 60}m`}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <NumberField
          size="sm"
          min={1}
          max={1440}
          value={minutes}
          onValueChange={(value) => setMinutes(value ?? 10)}
          className="min-w-0 flex-1"
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease minutes`} />
            <NumberFieldInput aria-label={gt`Timer minutes`} />
            <NumberFieldIncrement aria-label={gt`Increase minutes`} />
          </NumberFieldGroup>
        </NumberField>
        <span className="shrink-0 text-muted-foreground text-xs">{gt`min`}</span>
        <Button
          size="xs"
          variant="default"
          disabled={busy}
          onClick={() => startWith(Math.round(minutes * 60))}
        >
          {submitLabel}
        </Button>
        {onCancel !== null ? (
          <Button size="xs" variant="ghost" disabled={busy} onClick={onCancel}>
            {gt`Cancel`}
          </Button>
        ) : null}
      </div>
      <input
        type="text"
        value={label}
        placeholder={gt`Label (optional)`}
        aria-label={gt`Timer label`}
        onChange={(event) => setLabel(event.currentTarget.value)}
        className="w-full border-transparent border-b bg-transparent px-0.5 py-1 text-foreground text-xs outline-none transition-colors placeholder:text-muted-foreground/70 hover:border-input focus:border-ring"
      />
    </div>
  );
}

/** The thread's wall-clock time budget, ticking live in the details card. */
export function ThreadDetailsTimer({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.threadTimerLive({ environmentId, input: {} }),
    m,
  );
  const mutate = useAtomCommand(serverEnvironment.mutateThreadTimer, {
    label: "thread details timer",
  });
  const [busy, setBusy] = useState(false);
  const setupOpen = useThreadTimerSetupStore((state) => state.openByThreadId[threadId] === true);
  const setSetupOpenStore = useThreadTimerSetupStore((state) => state.setSetupOpen);
  const setSetupOpen = (open: boolean) => setSetupOpenStore(threadId, open);

  const timer = query.data?.timers.find((entry) => entry.threadId === threadId) ?? null;
  const running = timer !== null && timer.pausedRemainingSeconds === null;
  const deadlinePassed = useDeadlinePassed(
    running && timer !== null ? timer.deadlineEpochMs : null,
  );
  const expired = running && deadlinePassed;

  const runMutation = (input: ThreadTimerMutateInput, failureTitle: string) => {
    if (busy) return;
    setBusy(true);
    void mutate({ environmentId, input }).then(
      (result) => {
        setBusy(false);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: failureTitle,
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                String(squashAtomCommandFailure(result)),
            }),
          );
        }
      },
      () => setBusy(false),
    );
  };

  const startTimer = (budgetSeconds: number, label: string | null) => {
    runMutation({ action: "start", threadId, budgetSeconds, label }, gt`Could not start timer`);
    setSetupOpen(false);
  };

  const labelText = timer?.label?.trim() || gt`Time budget`;
  const totalClock = timer !== null ? formatClockSeconds(timer.budgetSeconds) : null;

  if (timer === null) {
    return (
      <section className="border-t border-border/65 px-4.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <TimerIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="max-w-24 truncate font-medium text-foreground text-xs">
              {gt`Time budget`}
            </span>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => setSetupOpen(!setupOpen)}
          >
            {setupOpen ? gt`Close` : gt`Set`}
          </Button>
        </div>
        {setupOpen ? (
          <TimerSetupPanel
            busy={busy}
            submitLabel={gt`Start`}
            onStart={startTimer}
            onCancel={null}
          />
        ) : null}
      </section>
    );
  }

  // Running, stopped, and expired share one geometry: the same header row, the
  // same always-rendered meter, and the same button grid. Only tint, color,
  // and weight change between states. The status word lives in a fixed-width
  // right-aligned slot so the clock never moves when it appears or disappears.
  const statusWord = expired
    ? gt`Time's up`
    : timer.pausedRemainingSeconds !== null
      ? gt`Stopped`
      : null;
  const pausedFraction =
    timer.pausedRemainingSeconds !== null
      ? Math.min(1, Math.max(0, 1 - timer.pausedRemainingSeconds / timer.budgetSeconds))
      : null;

  const sectionTone = expired
    ? "border-warning/25 bg-warning-surface"
    : timer.pausedRemainingSeconds !== null
      ? "border-border/80 bg-muted/40 dark:bg-white/[0.03]"
      : "border-border/65";
  const iconTone = expired ? "text-warning" : "text-muted-foreground";
  const labelTone =
    timer.pausedRemainingSeconds !== null && !expired ? "text-muted-foreground" : "text-foreground";
  const statusTone = expired
    ? "font-semibold text-warning-foreground"
    : "font-medium text-muted-foreground";
  const meterFillTone = expired
    ? "bg-warning"
    : timer.pausedRemainingSeconds !== null
      ? "bg-muted-foreground/60"
      : "bg-foreground/80";

  const { deadlineEpochMs, budgetSeconds } = timer;
  const isLive = running && !expired;

  const meterRef = (node: HTMLElement | null) => {
    if (!node || !isLive) return;
    const write = () => {
      const remainingMs = Math.max(0, deadlineEpochMs - Date.now());
      const elapsedFraction = Math.min(1, Math.max(0, 1 - remainingMs / (budgetSeconds * 1000)));
      node.style.width = `max(${(elapsedFraction * 100).toFixed(1)}%, 6px)`;
    };
    write();
    return secondTick.subscribe(write);
  };

  const clockContent = isLive ? (
    <span className="flex items-baseline gap-1 text-xs">
      <span
        ref={tickTextContent(
          (nowMs) => formatClockSeconds(Math.max(0, deadlineEpochMs - nowMs) / 1000),
          true,
        )}
        className="font-medium text-foreground tabular-nums"
      />
      <span className="text-muted-foreground">/</span>
      <span className="text-muted-foreground tabular-nums">{totalClock}</span>
    </span>
  ) : expired ? (
    <span className="text-muted-foreground text-xs tabular-nums">{totalClock}</span>
  ) : (
    <span className="font-medium text-foreground/85 text-xs tabular-nums">
      {formatClockSeconds(timer.pausedRemainingSeconds ?? 0)}
    </span>
  );

  return (
    <section className={`border-t px-4.5 py-3 ${sectionTone}`}>
      <button
        type="button"
        className="flex w-full cursor-pointer items-center justify-between gap-2 text-start"
        aria-expanded={setupOpen}
        onClick={() => setSetupOpen(!setupOpen)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <TimerIcon className={`size-3.5 shrink-0 ${iconTone}`} aria-hidden />
          <span className={`max-w-24 truncate font-medium text-xs ${labelTone}`}>{labelText}</span>
        </span>
        <span className="flex shrink-0 items-baseline gap-1.5">
          <span
            className={`w-[4.25rem] whitespace-nowrap text-right text-xs ${statusTone}`}
            aria-hidden={statusWord === null}
          >
            {statusWord}
          </span>
          {clockContent}
        </span>
      </button>
      <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
        {isLive ? (
          <div ref={meterRef} className={`h-full rounded-full ${meterFillTone}`} />
        ) : expired ? (
          <div className={`h-full w-full rounded-full ${meterFillTone}`} />
        ) : (
          <div
            className={`h-full rounded-full ${meterFillTone}`}
            style={{ width: `${((pausedFraction ?? 0) * 100).toFixed(1)}%` }}
          />
        )}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {isLive ? (
          <>
            <Button
              size="xs"
              variant="outline"
              className="w-full"
              disabled={busy}
              onClick={() =>
                runMutation(
                  { action: "extend", threadId, deltaSeconds: 300 },
                  gt`Could not extend timer`,
                )
              }
            >
              {gt`+5m`}
            </Button>
            <Button
              size="xs"
              variant="outline"
              className="w-full"
              disabled={busy}
              onClick={() => runMutation({ action: "pause", threadId }, gt`Could not stop timer`)}
            >
              {gt`Stop`}
            </Button>
          </>
        ) : expired ? (
          <>
            <Button
              size="xs"
              variant="warning-outline"
              className="w-full"
              disabled={busy}
              onClick={() =>
                runMutation(
                  { action: "extend", threadId, deltaSeconds: 300 },
                  gt`Could not extend timer`,
                )
              }
            >
              {gt`+5m`}
            </Button>
            <Button
              size="xs"
              variant="destructive-outline"
              className="w-full"
              disabled={busy}
              onClick={() => runMutation({ action: "clear", threadId }, gt`Could not clear timer`)}
            >
              {gt`Clear`}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="xs"
              variant="default"
              className="w-full"
              disabled={busy}
              onClick={() =>
                runMutation({ action: "resume", threadId }, gt`Could not resume timer`)
              }
            >
              {gt`Resume`}
            </Button>
            <Button
              size="xs"
              variant="destructive-outline"
              className="w-full"
              disabled={busy}
              onClick={() => runMutation({ action: "clear", threadId }, gt`Could not clear timer`)}
            >
              {gt`Clear`}
            </Button>
          </>
        )}
      </div>
      {setupOpen ? (
        <TimerSetupPanel
          busy={busy}
          submitLabel={gt`Replace`}
          onStart={startTimer}
          onCancel={() => setSetupOpen(false)}
        />
      ) : null}
    </section>
  );
}
