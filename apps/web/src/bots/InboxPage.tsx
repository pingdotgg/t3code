import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  InboxPayload,
  type DecideInboxInput,
  type EnvironmentId,
  type InboxItem,
  type InboxState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../components/ui/button";
import { Label } from "../components/ui/label";
import { SidebarInset } from "../components/ui/sidebar";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages } from "./messages";
import { inboxEnvironment } from "./state";

const pageSize = 20;
const isInboxPayload = Schema.is(InboxPayload);

function InboxCard({ item, environmentId }: { item: InboxItem; environmentId: EnvironmentId }) {
  const m = useMessages();
  const reasonId = useId();
  const canDecide = useAtomValue(inboxEnvironment.decide.permissionAtom(environmentId));
  const source = useAtomValue(
    inboxEnvironment.source({ environmentId, input: { messageId: item.message.id } }),
  );
  const submitDecision = useAtomCommand(inboxEnvironment.decide, { reportFailure: false });
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"reason" | "decided" | "failed" | null>(null);

  const payload = item.message.payload;
  if (!isInboxPayload(payload)) return null;
  const origin = AsyncResult.getOrElse(source, () => undefined);
  const thread = origin?.kind === "thread" ? { environmentId, threadId: origin.threadId } : null;
  const sourceMessage = AsyncResult.isFailure(source)
    ? botsMessages.inboxSourceFailed
    : origin?.kind === "deleted"
      ? botsMessages.inboxSourceDeleted
      : origin?.kind === "forbidden"
        ? botsMessages.inboxSourceForbidden
        : origin?.kind === "none"
          ? botsMessages.inboxSourceNone
          : null;

  async function decide(decision: DecideInboxInput) {
    if (decision.kind === "rejected" && !decision.reason.trim()) {
      setError("reason");
      return;
    }
    setError(null);
    setBusy(true);
    const result = await submitDecision({
      environmentId,
      input: { messageId: item.message.id, decision },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      setError(
        failure?._tag === "AlreadyDecidedError"
          ? "decided"
          : failure?._tag === "ReasonRequiredError"
            ? "reason"
            : "failed",
      );
    }
  }

  return (
    <article className="grid min-w-0 gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
      <h2 className="text-base font-semibold wrap-anywhere">
        {thread ? (
          <Link
            to="/$environmentId/$threadId"
            params={thread}
            className="underline-offset-4 hover:underline"
          >
            {payload.title}
          </Link>
        ) : (
          payload.title
        )}
      </h2>
      <p className="whitespace-pre-wrap text-sm wrap-anywhere">{payload.detail}</p>
      <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="font-medium">{m(botsMessages.inboxBasis)}</dt>
        <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{payload.basis}</dd>
        <dt className="font-medium">{m(botsMessages.inboxProposedAction)}</dt>
        <dd className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
          {payload.proposedAction}
        </dd>
      </dl>
      {thread && (
        <Link
          to="/$environmentId/$threadId"
          params={thread}
          className="inline-flex w-fit items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
        >
          {m(botsMessages.inboxOpenSource)}
          <ArrowUpRightIcon className="size-3.5" aria-hidden />
        </Link>
      )}
      {sourceMessage && <p className="text-sm text-muted-foreground">{m(sourceMessage)}</p>}
      {item.decision ? (
        <div className="grid gap-1 border-t border-border pt-3 text-sm">
          <p className="font-medium">
            {m(
              item.decision.kind === "adopted"
                ? botsMessages.inboxAdopted
                : botsMessages.inboxRejected,
            )}
          </p>
          {item.decision.kind === "rejected" && (
            <p className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
              {item.decision.reason}
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-2 border-t border-border pt-3">
          {rejecting ? (
            <form
              className="grid gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void decide({ kind: "rejected", reason });
              }}
            >
              <Label htmlFor={reasonId}>{m(botsMessages.inboxReason)}</Label>
              <Textarea
                id={reasonId}
                rows={2}
                required
                aria-invalid={error === "reason"}
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value);
                  if (error === "reason") setError(null);
                }}
              />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="destructive" size="sm" disabled={!canDecide || busy}>
                  {m(botsMessages.inboxReject)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setRejecting(false);
                    setError(null);
                  }}
                >
                  {m(botsMessages.cancel)}
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={!canDecide || busy}
                onClick={() => void decide({ kind: "adopted" })}
              >
                {m(botsMessages.inboxAdopt)}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!canDecide || busy}
                onClick={() => setRejecting(true)}
              >
                {m(botsMessages.inboxReject)}
              </Button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {m(
                error === "reason"
                  ? botsMessages.inboxReasonRequired
                  : error === "decided"
                    ? botsMessages.inboxAlreadyDecided
                    : botsMessages.inboxDecisionFailed,
              )}
            </p>
          )}
        </div>
      )}
    </article>
  );
}

function InboxList({ environmentId, state }: { environmentId: EnvironmentId; state: InboxState }) {
  const m = useMessages();
  const [cursors, setCursors] = useState<readonly number[]>([]);
  const beforeSeq = cursors.at(-1);
  const data = useAtomValue(
    inboxEnvironment.list({
      environmentId,
      input: {
        state,
        page: { limit: pageSize + 1, ...(beforeSeq === undefined ? {} : { beforeSeq }) },
      },
    }),
  );
  const items = AsyncResult.getOrElse(data, () => []);
  const visible = items.slice(0, pageSize);
  const nextCursor = items.length > pageSize ? visible.at(-1)?.message.seq : undefined;
  return (
    <section
      className="grid gap-3"
      aria-label={m(state === "pending" ? botsMessages.inboxPending : botsMessages.inboxDecided)}
    >
      {AsyncResult.isInitial(data) && (
        <p role="status" className="text-sm text-muted-foreground">
          {m(botsMessages.loading)}
        </p>
      )}
      {AsyncResult.isFailure(data) && (
        <p role="alert" className="text-sm text-destructive">
          {m(botsMessages.inboxLoadFailed)}
        </p>
      )}
      {AsyncResult.isSuccess(data) && items.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
          {m(state === "pending" ? botsMessages.inboxEmptyPending : botsMessages.inboxEmptyDecided)}
        </p>
      )}
      {visible.map((item) => (
        <InboxCard key={item.message.id} item={item} environmentId={environmentId} />
      ))}
      {(beforeSeq !== undefined || nextCursor !== undefined) && (
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={beforeSeq === undefined}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            {m(botsMessages.inboxPrevious)}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={nextCursor === undefined}
            onClick={() => {
              if (nextCursor !== undefined) setCursors([...cursors, nextCursor]);
            }}
          >
            {m(botsMessages.inboxNext)}
          </Button>
        </div>
      )}
    </section>
  );
}

export function InboxPage() {
  const m = useMessages();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [state, setState] = useState<InboxState>("pending");
  return (
    <SidebarInset className="scrollbar-gutter-both min-h-0 overflow-auto">
      <div className="mx-auto grid w-full max-w-3xl gap-5 p-4 sm:p-6">
        <header className="grid gap-3">
          <h1 className="text-xl font-semibold">{m(botsMessages.inbox)}</h1>
          <ToggleGroup
            aria-label={m(botsMessages.inbox)}
            value={[state]}
            onValueChange={([next]) => {
              if (next === "pending" || next === "decided") setState(next);
            }}
          >
            <Toggle value="pending">{m(botsMessages.inboxPending)}</Toggle>
            <Toggle value="decided">{m(botsMessages.inboxDecided)}</Toggle>
          </ToggleGroup>
        </header>
        {environmentId ? (
          <InboxList
            key={`${environmentId}:${state}`}
            environmentId={environmentId}
            state={state}
          />
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {m(botsMessages.loading)}
          </p>
        )}
      </div>
    </SidebarInset>
  );
}
