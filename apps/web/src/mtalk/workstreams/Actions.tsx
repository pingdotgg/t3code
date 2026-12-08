import { dictionary } from "./dictionary";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { useEnvironments } from "../../state/environments";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import {
  threadKey,
  unattendedPrs,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { WorkstreamThread } from "@t3tools/contracts";
import {
  useQuietThreadShell,
  useQuietThreadProjection,
  useProjects,
  readThreadShell,
} from "../../state/entities";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope, readEnvironmentScope } from "../../state/session";
import { readEnvironment } from "../../state/environments";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { threadEnvironment } from "../../state/threads";
import { useThreadActions } from "../../hooks/useThreadActions";
import { newMessageId, newThreadId } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../components/ui/dialog";
import { useWorkstreams } from "./hooks";
import { useWorkstreamWriteAccess, useWorkstreamAvailability } from "./availability";
import { useWorkstreamDrafts, fillReply } from "./actionState";
import { Panel, ThreadLink, PrState } from "./Page";
import { PendingRequest } from "./Requests";
import { NewWorkstreamThread } from "./NewThread";

export function ThreadControls({ thread, name }: { thread: WorkstreamThread; name?: string }) {
  const { settleThread, unsettleThread } = useThreadActions();
  const a = useWorkstreamAvailability(thread.environmentId);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const settle = async () => {
    setBusy(true);
    const result = await (thread.settledAt ? unsettleThread : settleThread)(
      scopeThreadRef(thread.environmentId, thread.threadId),
    );
    setBusy(false);
    setError(result._tag !== "Success");
  };
  return (
    <div className="flex flex-wrap gap-1" aria-description={a.reason ?? undefined}>
      {name ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={!a.canOperate}
          onClick={() => fillReply(name, scopeThreadRef(thread.environmentId, thread.threadId))}
        >
          <T>Message</T>
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        disabled={
          busy || !a.canOperate || (!thread.settledAt && (thread.working || thread.waiting))
        }
        onClick={() => {
          void settle();
        }}
      >
        {thread.settledAt ? gt`Reopen` : gt`Settle`}
      </Button>
      {a.reason ? <span className="text-xs text-muted-foreground">{a.reason}</span> : null}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          <T>Could not change this thread. Open thread to check it.</T>
        </span>
      ) : null}
    </div>
  );
}
export function ThreadComposer({ workstream }: { workstream: Workstream }) {
  const drafts = useWorkstreamDrafts();
  const latest = workstream.threads.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!;
  const selected =
    workstream.threads.find((t) => threadKey(t) === drafts.targets[workstream.name]) ?? latest;
  return <ComposerTarget workstream={workstream} thread={selected} />;
}
function ComposerTarget({
  workstream,
  thread,
}: {
  workstream: Workstream;
  thread: WorkstreamThread;
}) {
  const drafts = useWorkstreamDrafts();
  const gt = useGT();
  const environments = useEnvironments();
  const label = (id: WorkstreamThread["environmentId"]) =>
    environments.presentationById.get(id)?.entry.target.label ?? gt`Unknown machine`;
  const ref = scopeThreadRef(thread.environmentId, thread.threadId);
  const shell = useQuietThreadShell(ref);
  const detail = useQuietThreadProjection(shell?.hasPendingUserInput ? ref : null);
  const a = useWorkstreamAvailability(thread.environmentId);
  const send = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [newThread, setNewThread] = useState(false);
  const text = drafts.text[workstream.name] ?? "";
  const preparing =
    shell?.runtime?.status === "preparing" ||
    shell?.latestRun?.status === "preparing" ||
    shell?.source.activityRunStatus === "preparing";
  const blocked = !a.canOperate || shell?.hasPendingApprovals || preparing;
  const messageAnswered = detail?.projection.runtimeRequests.some(
    (r) =>
      r.status === "pending" && r.kind === "user_input" && r.responseCapability.type === "message",
  );
  const submit = async () => {
    if (!shell || blocked || !text.trim()) return;
    setBusy(true);
    const result = await send({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        dispatchMode: "queue",
      },
    });
    setBusy(false);
    setError(result._tag !== "Success");
    if (result._tag === "Success")
      useWorkstreamDrafts.setState((s) => ({
        text:
          s.text[workstream.name] === text ? dictionary(s.text, { [workstream.name]: "" }) : s.text,
      }));
  };
  return (
    <Panel title={gt`Message a thread`}>
      <div className="space-y-3">
        <Select
          value={threadKey(thread)}
          onValueChange={(key) => {
            if (key === "@new") setNewThread(true);
            else if (key)
              useWorkstreamDrafts.setState((s) => ({
                targets: dictionary(s.targets, { [workstream.name]: key }),
              }));
          }}
        >
          <SelectTrigger aria-label={gt`Message target`}>
            <SelectValue>
              {thread.title} · {a.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {workstream.threads.map((t) => (
              <SelectItem
                key={threadKey(t)}
                value={threadKey(t)}
                disabled={
                  environments.presentationById.get(t.environmentId)?.connection.phase !==
                  "connected"
                }
              >
                {t.title} · {label(t.environmentId)}
              </SelectItem>
            ))}
            <SelectItem value="@new">
              <T>New thread in this workstream</T>
            </SelectItem>
          </SelectPopup>
        </Select>
        <Textarea
          id={`workstream-reply-${workstream.name}`}
          aria-label={gt`Message`}
          placeholder={gt`Message…`}
          rows={4}
          value={text}
          onChange={(e) =>
            useWorkstreamDrafts.setState((s) => ({
              text: dictionary(s.text, { [workstream.name]: e.target.value }),
            }))
          }
        />
        <p className="text-xs text-muted-foreground">
          {a.reason ??
            (shell?.hasPendingApprovals
              ? gt`Answer the approval in the thread before sending a message.`
              : preparing
                ? gt`This thread is preparing its worktree. Open thread to follow setup.`
                : shell?.hasPendingUserInput
                  ? messageAnswered
                    ? gt`This message will be taken as the answer to the open question.`
                    : gt`This thread has a question open. A message here does not answer it.`
                  : gt`Queues behind a running turn. Edit or cancel queued messages in the thread.`)}
        </p>
        <div className="flex justify-between gap-2">
          <ThreadLink thread={thread}>
            <T>Open thread</T>
          </ThreadLink>
          <Button
            size="sm"
            disabled={busy || !!blocked || !text.trim()}
            onClick={() => {
              void submit();
            }}
          >
            <T>Send</T>
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Couldn't send. Your message is still here. Open the thread or try again.</T>
          </p>
        ) : null}
      </div>
      {newThread ? (
        <NewWorkstreamThread
          workstream={workstream}
          prompt={text}
          close={() => setNewThread(false)}
        />
      ) : null}
    </Panel>
  );
}
export function Moves({ threads, name }: { threads: readonly WorkstreamThread[]; name?: string }) {
  const gt = useGT();
  const data = useWorkstreams();
  const pending = threads.filter(
    (t) =>
      !t.snoozed &&
      (t.waiting ||
        t.reply ||
        t.failed ||
        t.interrupted ||
        (!t.settledAt &&
          !t.working &&
          t.pullRequests.every((p) => p.snapshot?.state === "merged"))),
  );
  return (
    <div className="space-y-3">
      {pending.map((t) =>
        t.waiting ? (
          <PendingRequest key={`${threadKey(t)}:${t.pendingRequestId ?? ""}`} thread={t} />
        ) : (
          <div key={threadKey(t)} className="space-y-2 rounded-md bg-secondary p-3">
            <ThreadLink thread={t} />
            <p className="text-xs text-muted-foreground">
              {t.failed || t.interrupted
                ? gt`Stopped mid-run`
                : t.reply
                  ? gt`Finished and waiting for your reply`
                  : gt`Ready to settle`}
            </p>
            <blockquote className="border-l-2 pl-3 text-sm text-muted-foreground">
              {data.digests.find((d) => threadKey(d) === threadKey(t))?.lastAssistant
                ? searchableMessageSegments({
                    role: "assistant",
                    text: data.digests.find((d) => threadKey(d) === threadKey(t))!.lastAssistant,
                    streaming: false,
                  })?.join(" ")
                : null}
            </blockquote>
            {name ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => fillReply(name, scopeThreadRef(t.environmentId, t.threadId))}
              >
                <T>Reply…</T>
              </Button>
            ) : null}
            <ThreadControls thread={t} {...(name ? { name } : {})} />
            <ThreadLink thread={t}>
              <T>Open thread</T>
            </ThreadLink>
          </div>
        ),
      )}
      {!pending.length ? (
        <p className="text-sm text-muted-foreground">
          <T>Nothing is waiting on you here.</T>
        </p>
      ) : null}
    </div>
  );
}
export function BabysitPrs({ workstream }: { workstream?: Workstream }) {
  const canWrite = useWorkstreamWriteAccess();
  const data = useWorkstreams();
  const [target, setTarget] = useState<{
    workstream: Pick<Workstream, "threads"> & { name?: string };
    prompt: string;
  } | null>(null);
  const prs = unattendedPrs(data.threads, data.accounts).filter(
    (p) => !workstream || workstream.prs.some((q) => p.url === q.url),
  );
  return (
    <>
      <div className="space-y-2">
        {prs.map((p) => {
          const group =
            workstream ?? data.workstreams.find((w) => w.prs.some((q) => p.url === q.url));
          return (
            <div key={p.url} className="flex flex-wrap items-center gap-2 text-sm">
              <a href={p.url} target="_blank" rel="noreferrer" className="flex-1">
                #{p.number} · {p.snapshot?.title}
              </a>
              <PrState pr={p} />
              <Button
                size="sm"
                variant="outline"
                disabled={!canWrite}
                onClick={() => {
                  const thread = data.threads.find((t) =>
                    t.pullRequests.some((q) => q.url === p.url),
                  );
                  if (group || thread)
                    setTarget({
                      workstream: group ?? { threads: [thread!] },
                      prompt: `Babysit this PR: ${p.url}. Read its current reviews and checks, verify findings, fix real issues, and watch it. Do not merge.`,
                    });
                }}
              >
                <T>Start babysit</T>
              </Button>
            </div>
          );
        })}
      </div>
      {target ? (
        <NewWorkstreamThread
          workstream={target.workstream}
          prompt={target.prompt}
          close={() => setTarget(null)}
        />
      ) : null}
    </>
  );
}
export function WorkstreamHeaderActions({ workstream }: { workstream: Workstream }) {
  const canWrite = useWorkstreamWriteAccess();
  const [create, setCreate] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [skipped, setSkipped] = useState<readonly WorkstreamThread[]>([]);
  const { settleThread } = useThreadActions();
  const gt = useGT();
  const open = workstream.threads.filter((t) => !t.settledAt);
  const settle = async () => {
    setBusy(true);
    const failures: WorkstreamThread[] = [];
    for (const t of open) {
      if (
        t.working ||
        t.waiting ||
        readEnvironment(t.environmentId)?.connection.phase !== "connected" ||
        !readEnvironmentScope(t.environmentId, AuthOrchestrationOperateScope)
      ) {
        failures.push(t);
        continue;
      }
      const result = await settleThread(scopeThreadRef(t.environmentId, t.threadId));
      if (result._tag !== "Success") failures.push(t);
    }
    setBusy(false);
    setSkipped(failures);
    if (!failures.length) setConfirm(false);
  };
  return (
    <>
      <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => setCreate(true)}>
        <T>New thread</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={!open.some((t) => t.automaticEligible)}
        onClick={() => setConfirm(true)}
      >
        <T>Settle all</T>
      </Button>
      {create ? (
        <NewWorkstreamThread workstream={workstream} close={() => setCreate(false)} />
      ) : null}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup>
          <DialogTitle>{gt`Settle ${{ count: open.length }} threads?`}</DialogTitle>
          <DialogDescription>
            <T>
              Open PRs will stop being watched. Running threads, pending requests, queued messages
              and background work are skipped. Reopening does not restore watches.
            </T>
          </DialogDescription>
          {skipped.length ? (
            <div role="alert" className="py-3 text-sm">
              <p>
                <T>Skipped or failed:</T>
              </p>
              {skipped.map((t) => (
                <p key={threadKey(t)}>
                  <ThreadLink thread={t} />
                </p>
              ))}
            </div>
          ) : null}
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={() => {
                void settle();
              }}
            >
              <T>Settle idle threads</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
export function AskWorkstream({ workstream }: { workstream: Workstream }) {
  const ids = useConnectedEnvironmentIds();
  const projects = useProjects();
  const navigate = useNavigate();
  const gt = useGT();
  const permitted = useEnvironmentsWithScope(workstream.threads, AuthOrchestrationOperateScope);
  const candidates = workstream.threads.filter(
    (t) => ids.includes(t.environmentId) && permitted.has(t.environmentId),
  );
  const counts = new Map(
    candidates.map((t) => [
      t.environmentId,
      candidates.filter((other) => other.environmentId === t.environmentId).length,
    ]),
  );
  const target =
    candidates.toSorted(
      (a, b) =>
        (counts.get(b.environmentId) ?? 0) - (counts.get(a.environmentId) ?? 0) ||
        b.updatedAt.localeCompare(a.updatedAt),
    )[0] ?? workstream.threads[0]!;
  const a = useWorkstreamAvailability(target.environmentId);
  const links = useLinkedEnvironments(target.environmentId);
  const unreachable = workstream.threads.filter(
    (t) => t.environmentId !== target.environmentId && !links.has(t.environmentId),
  );
  const drafts = useWorkstreamDrafts();
  const question = drafts.ask[workstream.name] ?? "";
  const setQuestion = (text: string) =>
    useWorkstreamDrafts.setState((s) => ({ ask: dictionary(s.ask, { [workstream.name]: text }) }));
  const environments = useEnvironments();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const send = async (confirmed = false) => {
    if (unreachable.length && !confirmed) {
      setConfirm(true);
      return;
    }
    const shell = readThreadShell(scopeThreadRef(target.environmentId, target.threadId));
    const project = projects.find(
      (p) => p.environmentId === target.environmentId && p.id === shell?.projectId,
    );
    if (!shell || !project || !question.trim() || !a.canOperate) return;
    setBusy(true);
    setError(false);
    const threadId = newThreadId();
    const reachable = workstream.threads.filter((t) => !unreachable.includes(t));
    const text = `${question}\n\nRead this workstream's reachable threads and PRs before answering. Workstream: ${workstream.name}\nThreads:\n${reachable.map((t) => `${t.title}: environment ${t.environmentId}, thread ${t.threadId}`).join("\n")}\nPRs:\n${workstream.prs.map((p) => p.url).join("\n")}${unreachable.length ? `\nUnavailable threads (do not claim to have read them): ${unreachable.map((t) => t.title).join(", ")}` : ""}`;
    const result = await start({
      environmentId: target.environmentId,
      input: {
        threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: shell.runtimeMode,
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: project.id,
            title: question.slice(0, 100),
            modelSelection: shell.modelSelection,
            runtimeMode: shell.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: new Date().toISOString(),
          },
        },
      },
    });
    if (result._tag === "Success") {
      setQuestion("");
      useWorkstreamDrafts.setState((s) => ({
        assignments: dictionary(s.assignments, {
          [threadKey({ environmentId: target.environmentId, threadId })]: {
            environmentId: target.environmentId,
            threadId,
            name: workstream.name,
          },
        }),
      }));
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(target.environmentId, threadId)),
      });
    } else setError(true);
    setBusy(false);
    setConfirm(false);
  };
  return (
    <Panel title={gt`Ask about this workstream`}>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Input
          aria-label={gt`Ask about this workstream`}
          placeholder={gt`Ask a question…`}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <Button size="sm" type="submit" disabled={busy || !a.canOperate || !question.trim()}>
          <T>Ask</T>
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted-foreground">
        {a.reason ??
          gt`Starts a new thread on ${{ machine: a.label }} to read this workstream and answer.`}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Couldn't start the workstream question. Try again or open a thread.</T>
        </p>
      ) : null}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup>
          <DialogTitle>
            <T>Some threads cannot be read</T>
          </DialogTitle>
          <DialogDescription>
            <T>The answering agent cannot reach these threads. Continue without them?</T>
          </DialogDescription>
          <ul className="py-3 text-sm">
            {unreachable.map((t) => (
              <li key={threadKey(t)}>
                {t.title} ·{" "}
                {environments.presentationById.get(t.environmentId)?.entry.target.label ??
                  gt`Unknown machine`}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={() => {
                void send(true);
              }}
            >
              <T>Continue without them</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </Panel>
  );
}
