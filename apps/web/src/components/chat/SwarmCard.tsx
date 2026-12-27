// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { useAtomValue } from "@effect/atom-react";
import { swarmPresentation, swarmTaskLabel } from "@t3tools/client-runtime/swarm";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmAction } from "@t3tools/contracts/swarm";
import { T, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, NetworkIcon } from "lucide-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export function SwarmCard({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef;
  onOpenThread: (id: ThreadId) => void;
}) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const { data: swarm } = useEnvironmentQuery(
    serverEnvironment.swarmLive({ environmentId, input: { threadId } }),
    m,
  );
  const allowed = useAtomValue(serverEnvironment.controlSwarm.permissionAtom(environmentId));
  const control = useAtomCommand(serverEnvironment.controlSwarm, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toggle, setToggle] = useState<{ id: string; expanded: boolean } | null>(null);
  if (!swarm) return null;
  const view = swarmPresentation(swarm);
  const expanded = toggle?.id === swarm.id ? toggle.expanded : view.controls.length > 0;
  const act = async (action: SwarmAction) => {
    setBusy(true);
    const result = await control({ environmentId, input: { id: swarm.id, action } });
    setBusy(false);
    setError(
      result._tag === "Failure" && !isAtomCommandInterrupted(result)
        ? atomCommandFailureMessage(result, m)
        : null,
    );
  };
  return (
    <section className="mx-auto mt-2 w-full max-w-3xl shrink-0 px-3 text-sm">
      <div className="rounded-xl border bg-card shadow-xs">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-start"
            aria-expanded={expanded}
            onClick={() => setToggle({ id: swarm.id, expanded: !expanded })}
          >
            {expanded ? (
              <ChevronDownIcon className="size-4 shrink-0" />
            ) : (
              <ChevronRightIcon className="size-4 shrink-0" />
            )}
            <NetworkIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0">
              <span className="block font-medium">{m(view.heading)}</span>
              <span className="block truncate text-xs text-muted-foreground" dir="auto">
                {swarm.title} · {m(view.progress)}
              </span>
            </span>
          </button>
          {allowed &&
            view.controls.map(({ action, label }) => (
              <Button
                key={action}
                size="sm"
                disabled={busy}
                variant={action === "cancel" ? "ghost-destructive" : "default"}
                onClick={() => void act(action)}
              >
                {m(label)}
              </Button>
            ))}
        </div>
        {error ? (
          <p role="alert" className="px-3 pb-2 text-destructive">
            {error}
          </p>
        ) : null}
        {expanded ? (
          <div className="max-h-[35vh] overflow-y-auto border-t px-3 text-xs">
            <div className="flex flex-wrap items-center gap-2 py-2 text-muted-foreground">
              {m(view.limits)}
              {view.verifier ? <Badge variant="info">{m(view.verifier)}</Badge> : null}
            </div>
            {view.notices.map((notice) => (
              <p className="mb-2 text-warning-foreground" key={m(notice)}>
                {m(notice)}
              </p>
            ))}
            <ol className="divide-y">
              {swarm.tasks.map((task) => {
                const { workerThreadId, verifierThreadId } = task;
                return (
                  <li key={task.id} className="flex flex-wrap items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 basis-52">
                      <div className="flex items-center gap-1.5">
                        {task.probe ? (
                          <Badge variant="warning">
                            <T>Probe</T>
                          </Badge>
                        ) : null}
                        <strong className="wrap-anywhere font-medium" dir="auto">
                          {task.title}
                        </strong>
                      </div>
                      <div className="mt-0.5 wrap-anywhere text-muted-foreground">
                        {task.target.instanceId} / {task.target.model}
                      </div>
                      {swarm.status === "proposed" || task.detail ? (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-muted-foreground">
                            {task.detail ? <T>Result</T> : <T>Instructions</T>}
                          </summary>
                          <p className="mt-1 whitespace-pre-wrap wrap-anywhere" dir="auto">
                            {task.detail ?? task.prompt}
                          </p>
                        </details>
                      ) : null}
                    </div>
                    <Badge
                      variant={
                        task.state === "failed"
                          ? "error"
                          : task.state === "completed"
                            ? "success"
                            : "secondary"
                      }
                    >
                      {m(swarmTaskLabel(task))}
                    </Badge>
                    {workerThreadId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenThread(workerThreadId)}
                      >
                        <T>Open worker</T>
                      </Button>
                    ) : null}
                    {verifierThreadId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenThread(verifierThreadId)}
                      >
                        <T>Verifier</T>
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>
        ) : null}
      </div>
    </section>
  );
}
