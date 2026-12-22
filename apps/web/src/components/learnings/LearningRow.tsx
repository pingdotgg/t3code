import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, Learning, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { readLocalApi } from "../../localApi";
import { useQuietThreadShellSelector } from "../../state/entities";
import { learningEnvironment } from "../../state/learnings";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";
import { LearningEditDialog } from "./LearningEditDialog";
import { LEARNING_KIND_LABELS, LEARNING_STATUS_LABELS } from "./learningLabels";

const selectTitle = (shell: EnvironmentThreadShell | null) => shell?.title.trim() ?? "";

function SourceThreadLink(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  // Empty for an older thread the shell leaves out, which still opens.
  const title = useQuietThreadShellSelector(ref, selectTitle);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="max-w-64 truncate underline underline-offset-2 hover:text-foreground"
    >
      {title || gt`Open source thread`}
    </Link>
  );
}

export function LearningRow({
  environmentId,
  learning,
  project,
  canChange,
  onDeleted,
}: {
  readonly environmentId: EnvironmentId;
  readonly learning: Learning;
  /** Its origin's title, absent when that project is not in T3 Code any more. */
  readonly project: string | undefined;
  readonly canChange: boolean;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const guidanceId = useId();
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const setStatus = useAtomCommand(learningEnvironment.setStatus, { reportFailure: false });
  const remove = useAtomCommand(learningEnvironment.remove, { reportFailure: false });
  const active = learning.status === "active";
  const source = learning.evidence[0];

  const run = async (
    title: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    setPending(true);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      });
    }
    return false;
  };
  const toggle = () =>
    run(gt`Could not change the learning`, () =>
      setStatus({
        environmentId,
        input: { id: learning.id, status: active ? "disabled" : "active" },
      }),
    );
  const confirmDelete = async () => {
    const confirmed = await readLocalApi()?.dialogs.confirm(
      `${gt`Delete this learning? You can't get it back.`}\n\n${learning.guidance}`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const deleted = await run(gt`Could not delete the learning`, () =>
      remove({ environmentId, input: { id: learning.id } }),
    );
    if (deleted) onDeleted();
  };

  return (
    <li className="px-4 py-3.5" aria-labelledby={guidanceId}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary">{m(LEARNING_KIND_LABELS[learning.kind])}</Badge>
        {active ? null : (
          <Badge variant="outline">{m(LEARNING_STATUS_LABELS[learning.status])}</Badge>
        )}
        {learning.recurrenceCount > 0 ? (
          <Badge variant="warning">
            {gt({
              context: "how often the user had to correct what this learning already covered",
            })`Recurred ${{ count: learning.recurrenceCount }}×`}
          </Badge>
        ) : null}
        {canChange ? (
          <div className="ms-auto flex items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              aria-describedby={guidanceId}
              onClick={() => setEditing(true)}
            >
              <T context="verb, edits a learning">Edit</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              aria-describedby={guidanceId}
              onClick={() => void toggle()}
            >
              {active ? (
                <T context="verb, stops giving a learning to agents">Disable</T>
              ) : learning.status === "disabled" ? (
                <T context="verb, gives a learning to agents again">Enable</T>
              ) : (
                <T context="verb, makes a replaced or archived learning active again">Restore</T>
              )}
            </Button>
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={pending}
              aria-describedby={guidanceId}
              onClick={() => void confirmDelete()}
            >
              <T context="verb, deletes a learning">Delete</T>
            </Button>
          </div>
        ) : null}
      </div>
      <p
        id={guidanceId}
        dir="auto"
        className="mt-2 text-sm font-medium whitespace-pre-wrap wrap-anywhere text-foreground"
      >
        {learning.guidance}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs wrap-anywhere text-muted-foreground">
        <dt className="font-medium">
          <T context="the situation a learning applies in">When</T>
        </dt>
        <dd dir="auto" className="whitespace-pre-wrap">
          {learning.situation}
        </dd>
        <dt className="font-medium">
          <T context="the reason behind a learning">Why</T>
        </dt>
        <dd dir="auto" className="whitespace-pre-wrap">
          {learning.reason}
        </dd>
      </dl>
      {learning.status === "superseded" ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          <T>A newer learning replaced this one. Restoring it swaps them back.</T>
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="max-w-64 truncate">
          {learning.projectId === null
            ? gt`Several projects`
            : (project ?? gt`Project no longer in T3 Code`)}
        </span>
        <span>
          <T>
            Learned{" "}
            <Var>
              <RelativeTime timestamp={learning.createdAt} />
            </Var>
          </T>
        </span>
        <span>
          {learning.deliveredCount === 0
            ? gt`Not delivered yet`
            : gt({
                context: "how many threads got this learning",
              })`Delivered ${{ count: learning.deliveredCount }}×`}
        </span>
        {learning.reinforcedCount > 0 ? (
          <span>
            {gt({
              context: "how often later threads confirmed this learning",
            })`Confirmed ${{ count: learning.reinforcedCount }}×`}
          </span>
        ) : null}
        {source === undefined ? null : (
          <SourceThreadLink environmentId={environmentId} threadId={source.threadId} />
        )}
      </div>
      {source === undefined ? null : (
        <Collapsible className="mt-1.5">
          <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-hidden">
            <ChevronRightIcon aria-hidden className="size-3 group-data-panel-open:rotate-90" />
            {gt({
              context: "quotes from threads that support a learning",
            })`Evidence (${{ count: learning.evidence.length }})`}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="mt-1.5 space-y-2 border-s-2 border-border/60 ps-3 text-xs">
              {learning.evidence.map((evidence) => (
                <li key={`${evidence.sourceId}:${evidence.quote}`} className="space-y-0.5">
                  <blockquote
                    dir="auto"
                    className={
                      evidence.sourceKind === "command"
                        ? "font-mono whitespace-pre-wrap wrap-anywhere"
                        : "whitespace-pre-wrap wrap-anywhere"
                    }
                  >
                    {evidence.quote}
                  </blockquote>
                  <div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
                    <span>
                      {evidence.sourceKind === "command"
                        ? gt({ context: "evidence: a command an agent ran" })`Command`
                        : gt({ context: "evidence: a message the user wrote" })`Your message`}
                    </span>
                    <span>
                      <RelativeTime timestamp={evidence.observedAt} />
                    </span>
                    <SourceThreadLink environmentId={environmentId} threadId={evidence.threadId} />
                  </div>
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
      <LearningEditDialog
        environmentId={environmentId}
        learning={learning}
        open={editing}
        onOpenChange={setEditing}
      />
    </li>
  );
}
