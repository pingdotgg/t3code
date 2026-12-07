import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProviderDriverKind,
  type DispatchPair,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { useState, type JSX } from "react";

import { buildThreadRouteParams } from "../../../threadRoutes";
import { Button, InlineButton } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { ProviderInstanceIcon } from "../ProviderInstanceIcon";
import { WorkLogBlock } from "../WorkLog";
import {
  defaultPickerMachine,
  isOtherAccountMove,
  machinePickerRows,
  type PickerMachineInput,
} from "./machinePicker.logic";
import { MoveAndStartDialog } from "./MoveAndStartDialog";
import { PairMachinePicker, PickerMachineInputs } from "./PairMachinePicker";
import { useStartPair } from "./useStartPair";

const CLAUDE = ProviderDriverKind.make("claudeAgent");

/** dp names models by alias ("sonnet"), which reads as a name once capitalised. */
function modelName(alias: string): string {
  return alias.length === 0 ? alias : alias[0]!.toUpperCase() + alias.slice(1);
}

function formatCeiling(usd: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: Number.isInteger(usd) ? 0 : 2,
  }).format(usd);
}

function PairAvatars() {
  return (
    <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
      {(["driver", "supervisor"] as const).map((seat) => (
        <span
          key={seat}
          className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted ring-2 ring-background"
        >
          <ProviderInstanceIcon driverKind={CLAUDE} displayName="Claude" size="compact" />
        </span>
      ))}
    </span>
  );
}

interface Notice {
  /** The snapshot the notice was about; a newer snapshot speaks for itself. */
  readonly updatedAt: string;
  readonly text: string;
  readonly detail: string | null;
}

/** A proposed pair on its planner: where it runs, and the way to start it or put it off. */
export function PairStartCard(props: {
  readonly environmentId: EnvironmentId;
  readonly plannerThreadId: ThreadId;
  readonly pair: DispatchPair;
}): JSX.Element {
  const { environmentId, plannerThreadId, pair } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const actions = useStartPair(environmentId, pair);
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [packFailure, setPackFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<"authorize" | "move" | null>(null);
  const [confirming, setConfirming] = useState<EnvironmentId | null>(null);
  const [notNowRequest, setNotNowRequest] = useState<{
    readonly updatedAt: string;
    readonly notNow: boolean;
  } | null>(null);
  const slug = pair.initiative;
  const folded =
    notNowRequest !== null && notNowRequest.updatedAt === pair.updatedAt
      ? notNowRequest.notNow
      : pair.notNow;
  const shownNotice = notice !== null && notice.updatedAt === pair.updatedAt ? notice : null;

  const putOff = async (notNow: boolean) => {
    setNotice(null);
    setNotNowRequest({ updatedAt: pair.updatedAt, notNow });
    const outcome = await actions.setNotNow(notNow);
    if (outcome.kind === "done") return;
    setNotNowRequest(null);
    if (outcome.kind === "failed") {
      toastManager.add(stackedThreadToast({ type: "error", title: outcome.message }));
    }
  };

  if (folded) {
    return (
      <WorkLogBlock>
        <div data-pair-start-card className="flex min-w-0 items-center gap-2.5 py-2 pr-1">
          <span className="flex min-w-0 flex-1 items-center gap-2.5 text-muted-foreground">
            <PairAvatars />
            <span className="min-w-0 truncate text-xs">
              <T>
                <span className="font-semibold">
                  <Var>{slug}</Var>
                </span>{" "}
                · Not started
              </T>
            </span>
          </span>
          <span className="text-xs">
            <InlineButton
              aria-label={gt("Start the {slug} pair", { slug })}
              touchTarget="padded"
              disabled={!actions.can.putOff}
              onClick={() => void putOff(false)}
            >
              <T>Start…</T>
            </InlineButton>
          </span>
        </div>
      </WorkLogBlock>
    );
  }

  const openPlanner = (target: EnvironmentId, threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(target, threadId)),
    });

  const authorize = async () => {
    setNotice(null);
    setBusy("authorize");
    const outcome = await actions.authorize();
    setBusy(null);
    if (outcome.kind === "failed") {
      setNotice({ updatedAt: pair.updatedAt, text: outcome.message, detail: null });
    } else if (outcome.kind === "unknown") {
      setNotice({
        updatedAt: pair.updatedAt,
        text: gt("RuCode couldn't confirm whether the pair started."),
        detail: null,
      });
    }
  };

  const moveAndStart = async (target: PickerMachineInput) => {
    setNotice(null);
    setBusy("move");
    const outcome = await actions.moveAndStart(target.environmentId, plannerThreadId);
    setBusy(null);
    setConfirming(null);
    // Once the chat has left, this card goes with it: what is left to say goes in a toast.
    const tell = (next: Omit<Notice, "updatedAt">, movedTo: ThreadId | null) => {
      setNotice({ ...next, updatedAt: pair.updatedAt });
      if (movedTo === null) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: next.text,
          ...(next.detail === null ? {} : { description: next.detail }),
        }),
      );
    };
    switch (outcome.kind) {
      case "started":
        openPlanner(target.environmentId, outcome.targetThreadId);
        return;
      case "not-cleaned-up":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: gt("The pair started on {machine}, but the copy here wasn't cleaned up.", {
              machine: target.label,
            }),
          }),
        );
        openPlanner(target.environmentId, outcome.targetThreadId);
        return;
      case "not-started-there":
        toastManager.add(stackedThreadToast({ type: "error", title: outcome.message }));
        openPlanner(target.environmentId, outcome.targetThreadId);
        return;
      case "pack-failed":
        setPackFailure(outcome.message);
        return;
      case "moved-without-pair":
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("This chat moved to {machine}, but the pair did not come with it.", {
              machine: target.label,
            }),
            description: outcome.message,
          }),
        );
        openPlanner(target.environmentId, outcome.targetThreadId);
        return;
      case "nothing-changed":
        tell(
          {
            text: gt("Nothing changed; the pair is still ready to start here."),
            detail: outcome.message,
          },
          null,
        );
        return;
      case "unknown":
        tell(
          { text: gt("RuCode couldn't confirm whether the move finished."), detail: null },
          outcome.targetThreadId,
        );
        return;
    }
  };

  return (
    <WorkLogBlock>
      <div data-pair-start-card className="@container/pair-start">
        <div className="flex min-w-0 items-center gap-2.5 py-2 pr-1 @max-md/pair-start:flex-wrap">
          <PairAvatars />
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold text-foreground">{slug}</span>
            <span className="block truncate text-2xs text-muted-foreground tabular-nums">
              {gt(
                "Ready to start · {parts, plural, one {{parts} part} other {{parts} parts}} in {waves, plural, one {{waves} wave} other {{waves} waves}}",
                { parts: pair.progress.partsTotal, waves: pair.progress.wavesTotal },
              )}
            </span>
          </span>
          <span className="flex shrink-0 flex-col items-end leading-tight @max-md/pair-start:basis-full @max-md/pair-start:items-start @max-md/pair-start:ps-8.5">
            <span className="text-xs font-medium text-foreground tabular-nums">
              {gt("{amount} ceiling", { amount: formatCeiling(pair.start.ceilingUsd) })}
            </span>
            <span className="text-2xs text-muted-foreground">
              {gt("{driver} driver · {supervisor} supervisor", {
                driver: modelName(pair.start.driverModel),
                supervisor: modelName(pair.start.supervisorModel),
              })}
            </span>
          </span>
        </div>
        <PickerMachineInputs environmentId={environmentId} plannerThreadId={plannerThreadId}>
          {(inputs) => {
            const rows = machinePickerRows(inputs, packFailure);
            const pickedRow = rows.find(
              (row) => row.input.environmentId === picked && row.disabled === null,
            );
            const chosenId = pickedRow?.input.environmentId ?? defaultPickerMachine(rows);
            const chosen = rows.find((row) => row.input.environmentId === chosenId) ?? null;
            const current = rows.find((row) => row.input.isCurrent)?.input ?? null;
            const moving = chosen !== null && !chosen.input.isCurrent;
            const otherAccount =
              moving && current !== null && isOtherAccountMove(current, chosen.input);
            const confirmTarget =
              rows.find((row) => row.input.environmentId === confirming) ?? null;
            const account = chosen?.input.account ?? "";
            const machine = chosen?.input.label ?? "";
            return (
              <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
                <p className="px-2 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">
                  <T>Run on</T>
                </p>
                <div className="py-1.5">
                  <PairMachinePicker rows={rows} value={chosenId} onValueChange={setPicked} />
                </div>
                {shownNotice === null ? null : (
                  <p role="alert" className="px-2 pb-1.5 text-xs text-destructive-foreground">
                    {shownNotice.detail === null
                      ? shownNotice.text
                      : `${shownNotice.text} ${shownNotice.detail}`}
                  </p>
                )}
                <div className="mt-1 flex min-w-0 flex-wrap items-center gap-3 border-t border-border/60 px-2 pt-2 pb-1">
                  <p className="min-w-0 flex-1 text-2xs leading-relaxed text-muted-foreground">
                    {chosen === null
                      ? null
                      : !moving
                        ? gt("The pair starts here, next to this chat.")
                        : otherAccount
                          ? gt(
                              "This chat moves to the {account} account first, so the planner and the pair share it.",
                              { account },
                            )
                          : gt(
                              "This chat moves to {machine} first, so the planner and the pair share it.",
                              { machine },
                            )}
                  </p>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null || !actions.can.putOff}
                      onClick={() => void putOff(true)}
                    >
                      <T>Not now</T>
                    </Button>
                    <Button
                      size="sm"
                      disabled={
                        chosen === null ||
                        chosen.disabled !== null ||
                        busy !== null ||
                        !(moving ? actions.can.move : actions.can.start)
                      }
                      onClick={() => {
                        if (moving) setConfirming(chosen.input.environmentId);
                        else void authorize();
                      }}
                    >
                      {busy === "authorize" ? <Spinner size="sm" /> : null}
                      {!moving
                        ? gt("Start pair")
                        : otherAccount
                          ? gt("Move to the {account} account and start…", { account })
                          : gt("Move to {machine} and start…", { machine })}
                    </Button>
                  </span>
                </div>
                {confirmTarget === null || current === null ? null : (
                  <MoveAndStartDialog
                    slug={slug}
                    current={current}
                    target={confirmTarget}
                    otherAccount={isOtherAccountMove(current, confirmTarget.input)}
                    running={busy === "move"}
                    onConfirm={() => void moveAndStart(confirmTarget.input)}
                    onCancel={() => setConfirming(null)}
                  />
                )}
              </div>
            );
          }}
        </PickerMachineInputs>
      </div>
    </WorkLogBlock>
  );
}
