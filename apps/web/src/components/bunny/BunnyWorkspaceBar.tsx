import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BUNNY_CONSTRAINTS_MAX_TOKENS, type BunnyWorkingStateKind } from "@t3tools/contracts/bunny";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  BotIcon,
  CheckIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { BunnyClaimCard } from "./BunnyClaimCard";
import {
  collectBunnyModelOptions,
  formatBunnyModelLabel,
  useBunnyCommands,
  useBunnySnapshot,
} from "./bunnyHooks";

export function BunnyWorkspaceBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const router = useRouter();
  const snapshot = useBunnySnapshot(props.environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const commands = useBunnyCommands();

  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [routingOpen, setRoutingOpen] = useState(false);
  const [claimsOpen, setClaimsOpen] = useState(true);
  const [newKind, setNewKind] = useState<BunnyWorkingStateKind>("constraint");
  const [newContent, setNewContent] = useState("");
  const [busy, setBusy] = useState(false);

  const modelOptions = collectBunnyModelOptions(providers);
  const [chiefKey, setChiefKey] = useState("");
  const [workerKey, setWorkerKey] = useState("");
  const [maxWorkers, setMaxWorkers] = useState(20);

  if (!snapshot?.initialized || snapshot.mainThreadId !== props.threadId) {
    return null;
  }

  const activeTasks = snapshot.tasks.filter((task) =>
    ["queued", "running", "blocked_gate", "completed_pending_review", "rework_requested"].includes(
      task.status,
    ),
  );
  const urgentGates = snapshot.inbox.filter(
    (item) =>
      item.status !== "resolved" &&
      (item.severity === "urgent_gate" || item.severity === "stall_alert"),
  );
  const batchedQuestions = snapshot.inbox.filter(
    (item) => item.status !== "resolved" && item.severity === "batched_question",
  );
  const pendingClaims = snapshot.claims.filter((claim) => claim.status === "pending");
  const activeLedger = snapshot.workingState.filter((entry) => entry.status === "active");

  const openWorker = (threadId: ThreadId) => {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId: props.environmentId, threadId }),
    });
  };

  const handleOpenRouting = () => {
    setChiefKey(
      snapshot.routing.chiefModel
        ? `${snapshot.routing.chiefModel.instanceId}::${snapshot.routing.chiefModel.model}`
        : (modelOptions[0]?.key ?? ""),
    );
    setWorkerKey(
      snapshot.routing.workerModel
        ? `${snapshot.routing.workerModel.instanceId}::${snapshot.routing.workerModel.model}`
        : (modelOptions[0]?.key ?? ""),
    );
    setMaxWorkers(snapshot.routing.maxConcurrentWorkers);
    setRoutingOpen((open) => !open);
  };

  const handleSaveRouting = async () => {
    const chief = modelOptions.find((option) => option.key === chiefKey)?.selection ?? null;
    const worker = modelOptions.find((option) => option.key === workerKey)?.selection ?? null;
    setBusy(true);
    await commands.updateRouting({
      environmentId: props.environmentId,
      input: {
        chiefModel: chief,
        workerModel: worker,
        enforceAsymmetricRouting: true,
        maxConcurrentWorkers: Math.max(1, Math.min(20, maxWorkers)),
      },
    });
    setBusy(false);
    setRoutingOpen(false);
  };

  const handleAddLedger = async () => {
    const content = newContent.trim();
    if (!content) return;
    setBusy(true);
    await commands.upsertWorkingState({
      environmentId: props.environmentId,
      input: { kind: newKind, spaceId: null, content },
    });
    setNewContent("");
    setBusy(false);
  };

  return (
    <div className="shrink-0 border-b border-border bg-muted/25 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
            <BotIcon className="size-3" />
            <T>Bunny Chief</T>
          </span>
          <button
            type="button"
            onClick={handleOpenRouting}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
          >
            <SlidersHorizontalIcon className="size-3" />
            <T>
              10% Chief:{" "}
              <Var>{formatBunnyModelLabel(snapshot.routing.chiefModel) ?? gt`Not set`}</Var> → 90%
              Worker:{" "}
              <Var>{formatBunnyModelLabel(snapshot.routing.workerModel) ?? gt`Not set`}</Var>
            </T>
          </button>
          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            <T>
              <Var>{activeTasks.length}</Var>/<Var>{snapshot.routing.maxConcurrentWorkers}</Var>{" "}
              active
            </T>
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {batchedQuestions.length > 0 ? (
            <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
              <MessageSquareDashedIcon className="size-3" />
              <T>
                <Var>{batchedQuestions.length}</Var> batched
              </T>
            </span>
          ) : null}
          {pendingClaims.length > 0 ? (
            <Button
              size="xs"
              variant={claimsOpen ? "secondary" : "outline"}
              onClick={() => setClaimsOpen((open) => !open)}
            >
              <T>
                <Var>{pendingClaims.length}</Var> pending claims
              </T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={ledgerOpen ? "secondary" : "outline"}
            onClick={() => setLedgerOpen((open) => !open)}
          >
            <BookOpenIcon className="mr-1 size-3" />
            <T>
              Ledger (<Var>{snapshot.renderedConstraintsTokenEstimate}</Var>/
              <Var>{BUNNY_CONSTRAINTS_MAX_TOKENS}</Var> tok)
            </T>
          </Button>
        </div>
      </div>

      {urgentGates.length > 0 ? (
        <div className="mt-2 space-y-1">
          {urgentGates.map((gate) => (
            <div
              key={gate.id}
              className="flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-2xs"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
                <span className="truncate font-medium">{gate.summary}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="xs" variant="outline" onClick={() => openWorker(gate.workerThreadId)}>
                  <T>Inspect / Approve</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Dismiss gate`}
                  onClick={() => {
                    void commands.resolveInboxItem({
                      environmentId: props.environmentId,
                      input: { id: gate.id },
                    });
                  }}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {routingOpen ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background p-2.5">
          <label className="flex items-center gap-1 text-2xs">
            <span className="text-muted-foreground">
              <T>Chief:</T>
            </span>
            <select
              className="rounded border border-border bg-background px-1.5 py-1 text-2xs"
              value={chiefKey}
              onChange={(event) => setChiefKey(event.target.value)}
            >
              {modelOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1 text-2xs">
            <span className="text-muted-foreground">
              <T>Worker:</T>
            </span>
            <select
              className="rounded border border-border bg-background px-1.5 py-1 text-2xs"
              value={workerKey}
              onChange={(event) => setWorkerKey(event.target.value)}
            >
              {modelOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1 text-2xs">
            <span className="text-muted-foreground">
              <T>Max workers:</T>
            </span>
            <input
              type="number"
              min={1}
              max={20}
              value={maxWorkers}
              onChange={(event) => setMaxWorkers(Number(event.target.value) || 20)}
              className="w-14 rounded border border-border bg-background px-1.5 py-1 text-2xs"
            />
          </label>
          <Button size="xs" disabled={busy} onClick={() => void handleSaveRouting()}>
            <T>Save</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setRoutingOpen(false)}>
            <T>Cancel</T>
          </Button>
        </div>
      ) : null}

      {ledgerOpen ? (
        <div className="mt-2 space-y-2 rounded-lg border border-border bg-background p-2.5">
          <div className="flex items-center gap-1.5">
            <select
              className="rounded border border-border bg-background px-1.5 py-1 text-2xs"
              value={newKind}
              onChange={(event) => setNewKind(event.target.value as BunnyWorkingStateKind)}
            >
              <option value="constraint">{gt`Constraint`}</option>
              <option value="correction">{gt`Correction`}</option>
              <option value="open_question">{gt`Open Question`}</option>
            </select>
            <input
              type="text"
              value={newContent}
              onChange={(event) => setNewContent(event.target.value)}
              placeholder={gt`Add persistent global rule (auto-injected into every worker)...`}
              className="h-7 flex-1 rounded border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
            />
            <Button
              size="xs"
              disabled={busy || !newContent.trim()}
              onClick={() => void handleAddLedger()}
            >
              <PlusIcon className="mr-1 size-3" />
              <T>Add</T>
            </Button>
          </div>
          {activeLedger.length === 0 ? (
            <div className="text-2xs text-muted-foreground">
              <T>No active ledger entries.</T>
            </div>
          ) : (
            <div className="max-h-40 space-y-1 overflow-y-auto">
              {activeLedger.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-start justify-between gap-2 rounded bg-muted/30 px-2 py-1 text-2xs"
                >
                  <div className="min-w-0 flex-1">
                    <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-3xs font-medium uppercase text-muted-foreground">
                      {entry.kind}
                    </span>
                    <span>{entry.content}</span>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Resolve entry`}
                    onClick={() => {
                      void commands.resolveWorkingState({
                        environmentId: props.environmentId,
                        input: { id: entry.id },
                      });
                    }}
                  >
                    <CheckIcon className="size-3" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {claimsOpen && pendingClaims.length > 0 ? (
        <div className="mt-2 grid gap-2 md:grid-cols-2">
          {pendingClaims.map((claim) => (
            <BunnyClaimCard
              key={claim.id}
              claim={claim}
              busy={busy}
              onOpenWorker={openWorker}
              onDecide={(input) => {
                setBusy(true);
                void commands
                  .decideClaim({ environmentId: props.environmentId, input })
                  .finally(() => setBusy(false));
              }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
