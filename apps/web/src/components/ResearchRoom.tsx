import { ResearchStudio } from "./ResearchStudio";
import { PlatformImport } from "./PlatformImport";
import type { StudioSource, Destination } from "./manuscriptWorkflow";
import { useLocalStorage } from "../hooks/useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  firstGroupAnswer,
  auditCitations,
  evidenceAtSend,
  maxRoomCharacters,
  roomChoices,
  roomPrompt,
  type RoomExcerpt,
  type RoomPhase,
} from "@t3tools/client-runtime/research-room";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { OrbitIcon } from "lucide-react";
import { useRef, useState } from "react";
import { newMessageId, newThreadId } from "../lib/utils";
import { useProjects, useThreadProjection, useVisibleThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { primaryServerProvidersAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { ResearchLibrary } from "./ResearchLibrary";
import { Button } from "./ui/button";
import { useDeveloperTools } from "../hooks/useResearchTools";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const field = "w-full min-w-0 rounded-lg border bg-background px-2 py-2 text-sm";
const card = "min-w-0 rounded-xl border bg-background p-3 space-y-2";
const subtle = "text-xs leading-relaxed text-muted-foreground";

type Source = StudioSource;
function readShelf(key: string): Source[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data))
      return data.filter(
        (s): s is Source =>
          typeof s?.id === "string" && typeof s.title === "string" && typeof s.text === "string",
      );
  } catch {
    return [];
  }
  return [];
}

type Discussion = { history: RoomExcerpt[]; question: string; ids: string[]; team: string[] };
function readDiscussion(key: string): Discussion | null {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      typeof data?.question === "string" &&
      Array.isArray(data.ids) &&
      data.ids.length <= 4 &&
      data.ids.every((id: unknown) => typeof id === "string") &&
      Array.isArray(data.team) &&
      data.team.every((id: unknown) => typeof id === "string") &&
      Array.isArray(data.history) &&
      data.history.every(
        (r: RoomExcerpt) => typeof r?.title === "string" && typeof r.text === "string",
      )
    )
      return data;
  } catch {
    return null;
  }
  return null;
}
function useParticipant(thread: EnvironmentThreadShell | undefined) {
  const projection = useThreadProjection(
    thread ? scopeThreadRef(thread.environmentId, thread.id) : null,
  )?.projection;
  if (!thread || !projection) return null;
  const run = projection.runs.find((r) => r.ordinal === 1);
  const answer = firstGroupAnswer(projection.runs, projection.messages);
  if (!answer?.text || answer.streaming || run?.status !== "completed") return null;
  return {
    title: run.modelSelection.instanceId + " / " + run.modelSelection.model,
    text: answer.text,
  };
}
function CitationAudit({ prompt, answer }: { prompt: string; answer: string }) {
  const gt = useGT();
  const sources = evidenceAtSend(prompt);
  if (!sources.length) return null;
  const rows = auditCitations(answer, sources);
  const labels = {
    unknown: gt`Unknown source`,
    number: gt`Check numbers`,
    direction: gt`Check direction or negation`,
    quote: gt`Quote mismatch`,
    weak: gt`Little wording in common`,
  };
  return (
    <details className="rounded-lg border p-2 text-xs">
      <summary className="cursor-pointer font-medium">
        <T>Citation review</T> ·{" "}
        {rows.length
          ? rows.filter((row) => row.issues.length).length + " / " + rows.length + " " + gt`flagged`
          : gt`No source markers found`}
      </summary>
      <p className={subtle}>
        <T>
          First 100 references. Compare the claim with the closest sentence. Wording checks cannot
          establish scientific support.
        </T>
      </p>
      {rows.map((row, i) => (
        <div
          key={row.id + ":" + row.claim + ":" + String(i)}
          className="mt-2 space-y-1 border-t pt-2 break-words"
        >
          <strong>
            [{row.id}] {row.title}
          </strong>
          <p>{row.claim}</p>
          <blockquote className="border-l-2 pl-2 text-muted-foreground">{row.passage}</blockquote>
          <p className="font-medium">
            {row.issues.length
              ? row.issues.map((issue) => labels[issue]).join(" · ")
              : gt`No wording flags`}
          </p>
        </div>
      ))}
    </details>
  );
}

function Reply({
  thread,
  selected,
  toggle,
  group = false,
}: {
  thread: EnvironmentThreadShell;
  selected: boolean;
  group?: boolean;
  toggle: (s: Source) => void;
}) {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const projection = useThreadProjection(ref)?.projection;
  const messages = projection?.messages ?? [];
  const second = messages.findIndex((m, i) => i > 0 && m.role === "user");
  const answer = group
    ? firstGroupAnswer(projection?.runs ?? [], messages)
    : messages.findLast((m) => m.role === "assistant" && m.runId === thread.latestRun?.runId);
  const model =
    projection?.runs.find((r) => r.id === answer?.runId)?.modelSelection ?? thread.modelSelection;
  const name = model.instanceId + " / " + model.model;
  const ready = answer && !answer.streaming && thread.latestRun?.status === "completed";
  return (
    <article className={card}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <strong className="truncate">{name}</strong>
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}

          className="shrink-0 underline"
        >
          <T>Open chat</T>
        </Link>
      </div>
      <p className="truncate text-xs text-muted-foreground">{thread.title}</p>
      {thread.hasPendingApprovals || thread.hasPendingUserInput ? (
        <p>
          <T>Open chat to respond.</T>
        </p>
      ) : null}
      {answer?.text ? (
        <div className="max-h-56 overflow-auto text-sm whitespace-pre-wrap break-words">
          {answer.text}
        </div>
      ) : (
        <p className={subtle}>{thread.latestRun?.status}</p>
      )}
      {answer?.text && !answer.streaming && (
        <CitationAudit
          prompt={
            messages.findLast((m) => m.role === "user" && m.runId === answer.runId)?.text ??
            (group || second < 0 ? (messages[0]?.text ?? "") : "")
          }
          answer={answer.text}
        />
      )}
      {ready && answer.text && !group ? (
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => toggle({ id: thread.id, title: name, text: answer.text })}
          />
          <T>Include reply in next round</T>
        </label>
      ) : null}
    </article>
  );
}

function ProjectRoom({ project }: { project: EnvironmentProject }) {
  const gt = useGT();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const choices = roomChoices(providers);
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const threads = useVisibleThreadShells()
    .filter(
      (t) =>
        t.environmentId === project.environmentId && t.projectId === project.id && !t.delegatedFrom,
    )
    .sort((a, b) => (b.latestUserMessageAt ?? "").localeCompare(a.latestUserMessageAt ?? ""));
  const [offset, setOffset] = useState(0);
  const [question, setQuestion] = useState("");
  const discussionKey = "kepler:group:v1:" + project.environmentId + ":" + project.id;
  const [discussion, setDiscussion] = useState(() => readDiscussion(discussionKey));
  const [phase, setPhase] = useState<RoomPhase>("group");
  const [picks, setPicks] = useState<string[]>(() => discussion?.team ?? []);
  const participants = discussion?.ids.map((id) => threads.find((t) => t.id === id)) ?? [];
  const answers = [
    useParticipant(participants[0]),
    useParticipant(participants[1]),
    useParticipant(participants[2]),
    useParticipant(participants[3]),
  ].filter((a) => a !== null);
  const [trimHistory, setTrimHistory] = useState(false);
  const history = discussion
    ? [
        ...(trimHistory ? [] : discussion.history),
        { title: gt`Researcher`, text: discussion.question },
        ...answers,
      ]
    : [];
  const [partial, setPartial] = useState(false);
  const pending = phase === "group" && participants.length > answers.length;
  const [reviewed, setReviewed] = useState("");
  const [replies, setReplies] = useState<Source[]>([]);
  const shelfKey = "kepler:sources:v1:" + project.environmentId + ":" + project.id;
  const [sources, setSources] = useState(() => readShelf(shelfKey));
  const [included, setIncluded] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [quote, setQuote] = useState("");
  const [preview, setPreview] = useState(false);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);
  const [notice, setNotice] = useState("");
  const active = sources.filter((s) => s.text && included.includes(s.id));
  const prompt = roomPrompt(
    phase,
    question,
    active,
    phase === "group" ? [...history, ...replies] : replies,
  );
  const team = choices.filter((c) => picks.includes(c.key));
  const valid =
    question.trim() &&
    prompt.length <= maxRoomCharacters &&
    team.length > 0 &&
    team.length === picks.length &&
    (phase !== "verify" || active.length > 0) &&
    (!preview || reviewed === prompt) &&
    (!pending || partial) &&
    (phase === "ask" || phase === "group" || replies.length > 0);
  function save(next: Source[]) {
    try {
      if (JSON.stringify(readShelf(shelfKey)) !== JSON.stringify(sources)) {
        setNotice(gt`The source list changed in another tab. Reopen this room.`);
        return false;
      }
      localStorage.setItem(shelfKey, JSON.stringify(next));
      setSources(next);
      setNotice("");
      return true;
    } catch {
      setNotice(gt`Browser storage unavailable or full. The change was not saved.`);
      return false;
    }
  }
  async function launch(
    { modelSelection }: Pick<Destination, "modelSelection">,
    id: ReturnType<typeof newThreadId>,
    message: string,
    name: string,
  ) {
    const createdAt = new Date().toISOString();
    const result = await start({
      environmentId: project.environmentId,
      input: {
        threadId: id,
        message: { messageId: newMessageId(), role: "user", text: message, attachments: [] },
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: project.id,
            title: name.trim().slice(0, 100),
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    });
    return result._tag === "Success";
  }
  async function send() {
    if (!valid || !preview || lock.current) return;
    if (
      phase === "group" &&
      JSON.stringify(readDiscussion(discussionKey)) !== JSON.stringify(discussion)
    ) {
      setNotice(gt`The discussion changed in another tab. Reopen this room.`);
      return;
    }
    const ids = team.map(() => newThreadId());
    lock.current = true;
    setSending(true);
    setNotice("");
    const results = await Promise.allSettled(
      team.map(async ({ modelSelection }, index) => {
        return launch({ modelSelection }, ids[index]!, prompt, question);
      }),
    );
    lock.current = false;
    setSending(false);
    const failed = team.filter((_, i) => {
      const r = results[i];
      return r?.status !== "fulfilled" || !r.value;
    });
    setNotice(
      failed.length
        ? gt`Launch unconfirmed. Inspect chats before retrying.` +
            " " +
            failed.map((f) => f.label).join(", ")
        : gt`Sent. Follow the replies below or open a chat to continue.`,
    );
    if (phase === "group" && failed.length < team.length) {
      const next = {
        history,
        question: question.trim(),
        ids: ids.filter((_, i) => !failed.includes(team[i]!)),
        team: picks,
      };
      setDiscussion(next);
      setTrimHistory(false);
      setQuestion("");
      setPartial(false);
      if (JSON.stringify(readDiscussion(discussionKey)) !== JSON.stringify(discussion)) {
        setNotice(gt`Sent, but another tab changed the group. Reopen this room before continuing.`);
      } else
        try {
          localStorage.setItem(discussionKey, JSON.stringify(next));
        } catch {
          setNotice(
            gt`Sent, but group history could not be saved. Individual chats remain available.`,
          );
        }
    } else if (phase !== "group") setPicks([]);
    setReplies([]);
    setOffset(0);
    setPreview(false);
  }
  return (
    <div className="space-y-4 text-sm">
      {notice && (
        <p role="status" className="rounded-lg bg-muted p-3">
          {notice}
        </p>
      )}
      <ResearchStudio
        scope={shelfKey}
        sources={sources}
        choices={choices}
        threads={threads}
        launch={launch}
        root={project.workspaceRoot}
      />
      {preview ? (
        <div className={card}>
          <strong>
            <T>Review the exact message</T>
          </strong>
          <p className={subtle}>
            <T>
              Each selected model gets this message in a new chat with access to the project.
              Provider limits, tool permissions and charges apply. Check your account in Providers
              before sending.
            </T>
          </p>
          <p className="break-all">{project.workspaceRoot}</p>
          {team.map((c) => (
            <div key={c.key} className="break-all font-medium">
              {c.label} · {c.provider.auth.status}{" "}
              {c.provider.auth.endpointUnknown ? gt`Endpoint unknown` : c.provider.auth.endpoint}
            </div>
          ))}
          {!valid && (
            <p role="alert">
              <T>A selection changed. Go back and check your models.</T>
            </p>
          )}
          <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-words">
            {reviewed}
          </pre>
          <div className="flex gap-2">
            <Button variant="outline" disabled={sending} onClick={() => setPreview(false)}>
              <T>Back</T>
            </Button>
            <Button disabled={!valid || sending} onClick={() => void send()}>
              <T>Send to selected models</T>
            </Button>
          </div>
        </div>
      ) : (
        <>
          {phase === "group" && discussion && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <strong>
                  <T>Shared discussion</T>
                </strong>
                <Button
                  variant="outline"
                  onClick={() => {
                    if (
                      !window.confirm(
                        gt`Clear this group history? Individual chats and saved sources will remain.`,
                      )
                    )
                      return;
                    if (
                      JSON.stringify(readDiscussion(discussionKey)) !== JSON.stringify(discussion)
                    ) {
                      setNotice(gt`The discussion changed in another tab. Reopen this room.`);
                      return;
                    }
                    try {
                      localStorage.removeItem(discussionKey);
                    } catch {
                      setNotice(gt`Could not clear the local history.`);
                      return;
                    }
                    setDiscussion(null);
                    setTrimHistory(false);
                    setPartial(false);
                    setReplies([]);
                    setIncluded([]);
                    setQuestion("");
                    setNotice("");
                  }}
                >
                  <T>New discussion</T>
                </Button>
              </div>
              {discussion.history.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs">
                    <T>Earlier messages included in this discussion</T> ·{" "}
                    {discussion.history.length}
                  </summary>
                  <div className="max-h-72 overflow-auto">
                    {discussion.history.map((item, i) => (
                      <div
                        className="border-b py-2 whitespace-pre-wrap break-words"
                        key={item.title + ":" + String(i)}
                      >
                        <strong>{item.title}</strong>
                        <p>{item.text}</p>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              <p className="rounded-xl bg-muted p-3 whitespace-pre-wrap break-words">
                {discussion.question}
              </p>
              <div className="grid gap-2 md:grid-cols-2">
                {participants.map((thread, i) =>
                  thread ? (
                    <Reply
                      key={thread.id}
                      thread={thread}
                      group

                      selected={false}
                      toggle={() => {}}
                    />
                  ) : (
                    <p className={subtle} key={discussion.ids[i]}>
                      <T>Waiting for chat or chat unavailable.</T>
                    </p>
                  ),
                )}
              </div>
              {pending && (
                <label className="flex gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={partial}
                    onChange={(e) => setPartial(e.target.checked)}
                  />
                  <T>Continue without unfinished or unavailable replies</T>
                </label>
              )}
            </div>
          )}
          <div className="grid gap-4 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap gap-1">
                {(["group", "ask", "critique", "synthesis", "verify"] as const).map((id, i) => (
                  <Button
                    key={id}
                    variant={phase === id ? "default" : "outline"}
                    aria-pressed={phase === id}
                    onClick={() => setPhase(id)}
                  >
                    {[gt`Group chat`, gt`Ask`, gt`Critique`, gt`Synthesize`, gt`Verify`][i]}
                  </Button>
                ))}
              </div>
              <p className={subtle}>
                {phase === "group"
                  ? gt`The team sees earlier group questions and completed answers on each follow-up. Check the recipients and sources before sending.`
                  : gt`Only selected replies and excerpts are shared with each model.`}
              </p>
              {phase === "verify" && (
                <p className={subtle}>
                  <T>
                    Select replies and source excerpts. A model will check each claim against the
                    excerpts and report missing or contradictory evidence.
                  </T>
                </p>
              )}
              <Textarea
                aria-label={gt`Research question`}
                rows={4}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder={gt`What are you investigating?`}
              />
              <select
                className={field}
                aria-label={gt`Add a model`}
                value=""
                disabled={picks.length >= 4}
                onChange={(e) => {
                  if (e.target.value) setPicks([...picks, e.target.value]);
                }}
              >
                <option value="">{gt`Add a model (up to four)`}</option>
                {choices.map((c) => (
                  <option key={c.key} value={c.key} disabled={picks.includes(c.key)}>
                    {c.label}
                  </option>
                ))}
              </select>
              {!choices.length && (
                <p className={subtle}>
                  <T>
                    Connect an agent in Providers. Use a supported account sign-in or your own API
                    credentials.
                  </T>
                </p>
              )}
              {picks.map((key) => {
                const c = choices.find((item) => item.key === key);
                return (
                  <div key={key} className="rounded-lg border p-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="break-all">{c?.label ?? gt`Unavailable selection`}</span>
                      <Button
                        variant="ghost"
                        onClick={() => setPicks(picks.filter((k) => k !== key))}
                      >
                        <T>Remove</T>
                      </Button>
                    </div>
                    {c && (
                      <div className={subtle}>
                        {c.provider.status} · {c.provider.auth.status}
                      </div>
                    )}
                  </div>
                );
              })}
              <Link to="/settings/providers" className="text-xs underline">
                <T>Providers</T>
              </Link>
            </div>
            <div className={card}>
              <strong>
                <T>Source library</T>
              </strong>
              <p className={subtle}>
                <T>Saved in this browser for this project. Check excerpts to share them.</T>
              </p>
              <PlatformImport
                save={(s) => {
                  if (save([...sources, { ...s, id: newMessageId() }]))
                    setNotice(gt`Record saved. Add it to the manuscript in the studio.`);
                }}
              />
              <ResearchLibrary
                scope={shelfKey}
                save={(s) => {
                  if (sources.some((item) => item.title === s.title && item.text === s.text)) {
                    setNotice(gt`Already saved.`);
                    return;
                  }
                  if (save([...sources, { ...s, id: newMessageId() }]))
                    setNotice(
                      s.text
                        ? gt`Saved. Check the excerpt to share it.`
                        : gt`Reference saved without evidence.`,
                    );
                }}
              />
              <div className="max-h-56 space-y-2 overflow-auto">
                {sources.map((s) => {
                  const match = quote ? s.text.indexOf(quote) : -1;
                  return (
                    <div key={s.id} className="border-t pt-2">
                      <label className="flex items-center gap-2 break-all">
                        <input
                          type="checkbox"
                          disabled={!s.text}
                          checked={included.includes(s.id)}
                          onChange={(e) =>
                            setIncluded(
                              e.target.checked
                                ? [...included, s.id]
                                : included.filter((id) => id !== s.id),
                            )
                          }
                        />
                        {s.title}
                      </label>
                      {quote && (
                        <div className={subtle}>
                          {match === -1 ? gt`No exact match` : gt`Exact match`}
                        </div>
                      )}
                      <details open={match >= 0}>
                        <summary className="cursor-pointer text-xs">
                          {s.text ? gt`Inspect excerpt` : gt`Reference only`}
                        </summary>
                        <p className="whitespace-pre-wrap break-words">
                          {match < 0 ? (
                            s.text
                          ) : (
                            <>
                              {s.text.slice(0, match)}
                              <mark>{quote}</mark>
                              {s.text.slice(match + quote.length)}
                            </>
                          )}
                        </p>
                        <Button
                          variant="ghost"
                          onClick={() => {
                            if (
                              window.confirm(
                                gt`Remove this excerpt from this browser? Sent chats keep their copies.`,
                              ) &&
                              save(sources.filter((x) => x.id !== s.id))
                            )
                              setIncluded(included.filter((id) => id !== s.id));
                          }}
                        >
                          <T>Remove</T>
                        </Button>
                      </details>
                    </div>
                  );
                })}
              </div>
              {sources.length > 0 && (
                <Input
                  aria-label={gt`Find exact quote`}
                  placeholder={gt`Find exact quote`}
                  value={quote}
                  onChange={(e) => setQuote(e.target.value)}
                />
              )}
              <details>
                <summary className="cursor-pointer font-medium">
                  <T>Add excerpt</T>
                </summary>
                <div className="mt-2 space-y-2">
                  <Input
                    aria-label={gt`Citation and page`}
                    placeholder={gt`Citation and page`}
                    maxLength={300}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                  <Textarea
                    aria-label={gt`Source text`}
                    placeholder={gt`Source text`}
                    value={excerpt}
                    rows={3}
                    onChange={(e) => setExcerpt(e.target.value)}
                  />
                  <Button
                    variant="outline"
                    disabled={!title.trim() || !excerpt.trim()}
                    onClick={() => {
                      if (
                        save([
                          ...sources,
                          { id: newMessageId(), title: title.trim(), text: excerpt },
                        ])
                      ) {
                        setTitle("");
                        setExcerpt("");
                      }
                    }}
                  >
                    <T>Save excerpt</T>
                  </Button>
                </div>
              </details>
            </div>
          </div>
          <div className="space-y-2">
            {replies.map((r) => (
              <div
                className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 text-xs"
                key={r.id}
              >
                <span className="truncate">
                  {r.title} · {r.text.slice(0, 80)}
                </span>
                <Button
                  variant="ghost"
                  onClick={() => setReplies(replies.filter((x) => x.id !== r.id))}
                >
                  <T>Remove</T>
                </Button>
              </div>
            ))}
            {phase !== "ask" && phase !== "group" && !replies.length && (
              <p className={subtle}>
                <T>Select replies below for this round.</T>
              </p>
            )}
            {phase === "group" && discussion && discussion.history.length > 0 && (
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={trimHistory}
                  onChange={(e) => setTrimHistory(e.target.checked)}
                />
                <T>
                  Keep only the latest exchange for future rounds. Older chats remain in the
                  project.
                </T>
              </label>
            )}
            {prompt.length > maxRoomCharacters && (
              <p role="alert">
                <T>Shorten the message or remove context. Maximum length is 80,000 characters.</T>
              </p>
            )}
            <Button
              disabled={!valid}
              onClick={() => {
                setNotice("");
                setReviewed(prompt);
                setPreview(true);
              }}
            >
              <T>Review message</T>
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <strong>
              <T>Project conversations</T>
            </strong>
            <div className="flex gap-1">
              <Button
                variant="ghost"
                disabled={!offset}
                onClick={() => setOffset(Math.max(0, offset - 6))}
              >
                <T>Newer</T>
              </Button>
              <Button
                variant="ghost"
                disabled={threads.length <= offset + 6}
                onClick={() => setOffset(offset + 6)}
              >
                <T>Older</T>
              </Button>
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {threads.slice(offset, offset + 6).map((t) => (
              <Reply
                key={t.id}
                thread={t}

                selected={replies.some((r) => r.id === t.id)}
                toggle={(s) =>
                  setReplies(
                    replies.some((r) => r.id === s.id)
                      ? replies.filter((r) => r.id !== s.id)
                      : [...replies, s],
                  )
                }
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export function ResearchRoom() {
  const gt = useGT();
  const [developer, setDeveloper] = useDeveloperTools();
  const environment = usePrimaryEnvironmentId();
  const projects = useProjects().filter((p) => p.environmentId === environment);
  const [id, setId] = useLocalStorage("kepler:project:" + environment, "", Schema.String);
  const project =
    projects.find((p) => p.id === id) ??
    (!id ? (projects.find((p) => p.title === "Research") ?? projects[0]) : undefined);
  return (
    <section className="mx-auto w-full max-w-6xl space-y-6 px-5 pt-4 pb-20 md:px-10">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium tracking-wide text-muted-foreground">
            <OrbitIcon size={18} /> <T>Kepler</T>
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">
            <T>Research room</T>
          </h1>
        </div>
        <div className="w-full space-y-2 sm:w-64">
          <select
            className={field}
            aria-label={gt`Research project`}
            value={project?.id ?? ""}
            onChange={(e) => setId(e.target.value)}
          >
            {!project && <option value="">{gt`Select a project`}</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={developer}
              onChange={(e) => setDeveloper(e.target.checked)}
            />
            <T>Show developer tools</T>
          </label>
        </div>
      </div>
      {project ? (
        <ProjectRoom key={project.environmentId + ":" + project.id} project={project} />
      ) : (
        <p>
          <T>Open a local project first.</T>
        </p>
      )}
    </section>
  );
}
