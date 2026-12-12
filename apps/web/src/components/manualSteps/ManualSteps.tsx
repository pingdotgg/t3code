import {
  manualStepChatHost,
  manualStepClassDetails,
  manualStepClassName,
  manualStepsFailureMessage,
  manualStepsCoverageText,
  detectedManualStepKey,
  type DetectedManualStepEntry,
  type ManualStepChatHost,
  type ManualStepClass,
  type ManualStepGroup,
  type ManualStepsView,
} from "@t3tools/client-runtime/state/manualSteps";
import { signInWalkEntries } from "@t3tools/client-runtime/state/manualStepsSignIn.logic";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link, useSearch } from "@tanstack/react-router";
import { ChevronRightIcon, CircleDollarSignIcon, KeyRoundIcon, LayersIcon } from "lucide-react";
import { lazy, Suspense, useId, useState, type MouseEvent } from "react";

import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { cn } from "../../lib/utils";
import { useManualSteps } from "../../state/manualSteps";
import { searchableSetting } from "../settings/settingsSearch";
import { detectedStepText, useOpenDetectedStep } from "./detectedManualStep";
import { SectionHeader } from "../SectionHeader";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { RefreshIcon } from "../ui/refresh-icon";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ManualStepCard } from "./ManualStepCard";
import { t } from "~/i18n";

// The guided sign-in carries the provider and MCP sign-in flows, which most visits never open.
const SignInAllDialog = lazy(() => import("./SignInAllDialog"));

/** Settings → Threads, at the ThreadPage token. */
function ConnectThreadPageLink(props: {
  readonly size?: "xs" | "sm";
  readonly environmentId?: EnvironmentId;
}) {
  return (
    <Button
      size={props.size ?? "sm"}
      variant="outline"
      render={
        <Link
          to="/settings/threads"
          search={props.environmentId ? { machine: props.environmentId } : {}}
          hash={searchableSetting("threadpage-token").id}
        />
      }
    >
      {t("Connect ThreadPage")}
    </Button>
  );
}

function stopRowActivation(event: MouseEvent) {
  event.stopPropagation();
}

/** A sign-in this machine noticed itself; the button opens the account or MCP server that fixes it. */
function DetectedStepRow(props: {
  readonly entry: DetectedManualStepEntry;
  readonly onOpen: (entry: DetectedManualStepEntry) => void;
}) {
  const { entry } = props;
  const text = detectedStepText(entry);
  const lapsed = entry.step.kind === "login-expired";
  const detailId = useId();
  return (
    <li className="list-none">
      {/* Pointer users may click anywhere on the row; the button is its one keyboard stop. */}
      <div
        onClick={() => props.onOpen(entry)}
        className="cursor-pointer rounded-md px-2 py-1.5 text-left select-none hover:bg-sidebar-row-hover"
      >
        <div className="flex h-5 min-w-0 items-center gap-1.5">
          <KeyRoundIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              lapsed ? "text-destructive-foreground" : "text-warning-foreground",
            )}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <span id={`${detailId}-step`} className="min-w-0 flex-1 truncate text-sm">
                  {text.step}
                </span>
              }
            />
            <TooltipPopup side="top">{text.step}</TooltipPopup>
          </Tooltip>
          <span className="shrink-0" onClick={stopRowActivation}>
            <Button
              size="xs"
              variant="outline"
              data-sidebar-row={`detected-step:${detectedManualStepKey(entry)}`}
              aria-describedby={`${detailId}-step ${detailId}`}
              onClick={() => props.onOpen(entry)}
            >
              {entry.step.kind === "connected-app-cap" ? t("Switch sign-in") : t("Sign in")}
            </Button>
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 ps-5 text-xs text-muted-foreground">
          <span
            id={detailId}
            className={cn(
              "min-w-0 flex-1 truncate",
              lapsed ? "font-medium text-destructive-foreground" : "",
            )}
          >
            {text.detail}
          </span>
        </div>
      </div>
    </li>
  );
}

type StartSignInWalk = (entries: ReadonlyArray<DetectedManualStepEntry>) => void;

/** A machine with several sign-ins to do gets one place to walk through all of them. */
function SignInAllRow(props: {
  readonly entries: ReadonlyArray<DetectedManualStepEntry>;
  readonly onStart: StartSignInWalk;
}) {
  const label = t("Sign in to all ({count})", { count: props.entries.length });
  const start = () => props.onStart(props.entries);
  return (
    <li className="list-none">
      {/* Pointer users may click anywhere on the row; the button is its one keyboard stop. */}
      <div
        onClick={start}
        className="flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 select-none hover:bg-sidebar-row-hover"
      >
        <span onClick={stopRowActivation}>
          <Button
            size="xs"
            variant="outline"
            data-sidebar-row={`sign-in-all:${props.entries[0]?.environmentId ?? ""}:${props.entries[0]?.step.machine ?? ""}`}
            onClick={start}
          >
            <KeyRoundIcon aria-hidden />
            {label}
          </Button>
        </span>
      </div>
    </li>
  );
}

const hasSeveralSignIns = (group: ManualStepGroup) => signInWalkEntries(group.detected).length >= 2;

function ManualStepsSkeleton() {
  return (
    <div aria-hidden className="grid gap-2 px-2 py-1.5">
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-3 w-3/5" />
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

function ThreadPageReads({
  view,
}: {
  readonly view: Extract<ManualStepsView, { status: "listed" }>;
}) {
  const nowMs = useNowMinuteMs();
  const coverage = manualStepsCoverageText(view.coverage, nowMs);
  return (
    <div role="status" className="grid gap-2 text-sm">
      {coverage && <p className="text-xs text-muted-foreground">{coverage}</p>}
      {view.readFailures.map(({ environmentId, machine, reason }) => (
        <div
          key={environmentId}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3"
        >
          <p>
            <strong>{machine}</strong> · {manualStepsFailureMessage(reason)}
          </p>
          {reason === "token-rejected" ||
          reason === "token-unreadable" ||
          reason === "access-denied" ? (
            <ConnectThreadPageLink size="xs" environmentId={environmentId} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function ManualStepsBody({ view }: { readonly view: ManualStepsView }) {
  if (view.status === "loading") return <ManualStepsSkeleton />;
  if (view.status === "not-connected") {
    return (
      <div className="grid justify-items-start gap-2 px-2 py-1.5 text-xs text-muted-foreground">
        <p>{t("Connect ThreadPage to see the steps only you can do, from every machine.")}</p>
        <ConnectThreadPageLink size="xs" />
      </div>
    );
  }
  return (
    <p className="px-2 py-1.5 text-xs text-muted-foreground">
      {t("Nothing needs your hands right now")}
    </p>
  );
}

function ManualStepsMachineSection(props: {
  readonly group: ManualStepGroup;
  readonly reviewEnvironmentId: EnvironmentId | null;
  readonly chatHosts: ReadonlyArray<ManualStepChatHost>;
  readonly selectedThreadId: string | undefined;
  readonly onStartSignInWalk: StartSignInWalk;
}) {
  const { group } = props;
  const chatHost = manualStepChatHost(props, group.machine);
  const headingId = useId();
  const openDetected = useOpenDetectedStep();
  return (
    <section aria-labelledby={headingId}>
      <SectionHeader id={headingId} title={group.machine} className="mb-2" />
      {group.detected.length > 0 ? (
        <ul
          ref={attachSidebarTree}
          aria-label={t("Sign-ins on {machine}", { machine: group.machine })}
          className="mb-3 flex flex-col gap-px rounded-2xl border border-border/70 bg-sidebar p-1.5 text-sidebar-foreground"
        >
          {hasSeveralSignIns(group) ? (
            <SignInAllRow
              entries={signInWalkEntries(group.detected)}
              onStart={props.onStartSignInWalk}
            />
          ) : null}
          {group.detected.map((entry) => (
            <DetectedStepRow
              key={detectedManualStepKey(entry)}
              entry={entry}
              onOpen={openDetected}
            />
          ))}
        </ul>
      ) : null}
      <ul className="flex flex-col gap-3">
        {group.steps.map((step) => (
          <ManualStepCard
            key={step.threadId}
            step={step}
            reviewEnvironmentId={props.reviewEnvironmentId}
            chatHost={chatHost}
            selected={step.threadId === props.selectedThreadId}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * Steps that share a root cause, folded into one item. It opens when the page was opened at one of
 * its steps, so the step can take focus.
 */
function ManualStepClassSection(props: {
  readonly entry: ManualStepClass;
  readonly reviewEnvironmentId: EnvironmentId | null;
  readonly chatHosts: ReadonlyArray<ManualStepChatHost>;
  readonly selectedThreadId: string | undefined;
}) {
  const { entry } = props;
  const holdsSelected = entry.steps.some((step) => step.threadId === props.selectedThreadId);
  const [open, setOpen] = useState(holdsSelected);
  const [seenSelected, setSeenSelected] = useState(props.selectedThreadId);
  if (seenSelected !== props.selectedThreadId) {
    setSeenSelected(props.selectedThreadId);
    if (holdsSelected) setOpen(true);
  }
  const money = entry.kind === "needs-you";
  const Icon = money ? CircleDollarSignIcon : LayersIcon;
  return (
    <li className="list-none rounded-2xl border border-border/70 bg-sidebar text-sidebar-foreground">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 rounded-2xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <Icon
            aria-hidden
            className={cn(
              "mt-0.5 size-4 shrink-0",
              money ? "text-warning-foreground" : "text-muted-foreground",
            )}
          />
          <span className="min-w-0 text-sm font-medium">{manualStepClassName(entry.classKey)}</span>
          <ChevronRightIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
          />
          <span className="col-start-2 flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {manualStepClassDetails(entry).map((detail) => (
              <span key={detail} className="min-w-0 truncate">
                {detail}
              </span>
            ))}
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ul className="flex flex-col gap-3 px-3 pb-3">
            {entry.steps.map((step) => (
              <ManualStepCard
                key={step.threadId}
                step={step}
                reviewEnvironmentId={props.reviewEnvironmentId}
                chatHost={manualStepChatHost(props, step.machine)}
                selected={step.threadId === props.selectedThreadId}
              />
            ))}
          </ul>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

/** Every step with its review: those that share a root cause together, the rest by machine. */
function ManualStepsPageList(props: {
  readonly classes: ReadonlyArray<ManualStepClass>;
  readonly groups: ReadonlyArray<ManualStepGroup>;
  readonly reviewEnvironmentId: EnvironmentId | null;
  readonly chatHosts: ReadonlyArray<ManualStepChatHost>;
  readonly selectedThreadId: string | undefined;
  readonly onStartSignInWalk: StartSignInWalk;
}) {
  const headingId = useId();
  return (
    <div className="flex flex-col gap-4">
      {props.classes.length > 0 ? (
        <section aria-labelledby={headingId}>
          <SectionHeader id={headingId} title={t("Same cause")} className="mb-2" />
          <ul className="flex flex-col gap-3">
            {props.classes.map((entry) => (
              <ManualStepClassSection
                key={entry.classKey}
                entry={entry}
                reviewEnvironmentId={props.reviewEnvironmentId}
                chatHosts={props.chatHosts}
                selectedThreadId={props.selectedThreadId}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {props.groups.map((group) => (
        <ManualStepsMachineSection
          key={group.machine}
          group={group}
          reviewEnvironmentId={props.reviewEnvironmentId}
          chatHosts={props.chatHosts}
          selectedThreadId={props.selectedThreadId}
          onStartSignInWalk={props.onStartSignInWalk}
        />
      ))}
    </div>
  );
}

/** The whole list, for the Manual steps page. */
export function ManualStepsPageContent() {
  // The walk keeps the sign-ins it started with and lives beside the list, since finishing one
  // refreshes the list, which can drop the row that opened it.
  const [signInWalk, setSignInWalk] = useState<ReadonlyArray<DetectedManualStepEntry> | null>(null);
  return (
    <>
      <ManualStepsPageBody onStartSignInWalk={setSignInWalk} />
      {signInWalk === null ? null : (
        <Suspense fallback={null}>
          <SignInAllDialog entries={signInWalk} onClose={() => setSignInWalk(null)} />
        </Suspense>
      )}
    </>
  );
}

function ManualStepsPageBody(props: { readonly onStartSignInWalk: StartSignInWalk }) {
  const { state, refresh } = useManualSteps();
  const { step: selectedThreadId } = useSearch({ from: "/_chat/manual-steps" });
  if (state === null) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("No connected machine can read ThreadPage. Update T3.CodeShip on one of them.")}
      </p>
    );
  }
  const { view } = state;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl min-w-[min(100%,22rem)] flex-1 text-sm leading-relaxed text-muted-foreground">
          {t(
            "Sign in where needed, then choose how to handle each pending step. Reply in ThreadPage to have the machine check again.",
          )}
        </p>
        <Button size="sm" variant="outline" disabled={state.refreshing} onClick={refresh}>
          <RefreshIcon size="sm" refreshing={state.refreshing} />
          {t("Refresh")}
        </Button>
      </div>
      {view.status === "listed" && <ThreadPageReads view={view} />}
      {view.status === "listed" && view.count > 0 ? (
        <ManualStepsPageList
          classes={view.classes}
          groups={view.groups}
          reviewEnvironmentId={view.reviewEnvironmentId}
          chatHosts={view.chatHosts}
          selectedThreadId={selectedThreadId}
          onStartSignInWalk={props.onStartSignInWalk}
        />
      ) : (
        <div className="rounded-2xl border border-border/70 bg-sidebar p-1.5 text-sidebar-foreground">
          <ManualStepsBody view={view} />
        </div>
      )}
    </div>
  );
}
