import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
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
import { Button } from "./ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const field = "w-full min-w-0 rounded-lg border bg-background px-2 py-2 text-sm";
const card = "min-w-0 rounded-xl border bg-background p-3 space-y-2";
const subtle = "text-xs leading-relaxed text-muted-foreground";

type Source = RoomExcerpt & { id: string };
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

function Reply({
  thread,
  selected,
  toggle,
  close,
}: {
  thread: EnvironmentThreadShell;
  selected: boolean;
  toggle: (s: Source) => void;
  close: () => void;
}) {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const projection = useThreadProjection(ref)?.projection;
  const answer = projection?.messages.findLast(
    (m) => m.role === "assistant" && m.runId === thread.latestRun?.runId,
  );
  const name = thread.modelSelection.instanceId + " / " + thread.modelSelection.model;
  const ready = answer && !answer.streaming && thread.latestRun?.status === "completed";
  return (
    <article className={card}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <strong className="truncate">{name}</strong>
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          onClick={close}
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
      {ready && answer.text ? (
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

function ProjectRoom({ project, close }: { project: EnvironmentProject; close: () => void }) {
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
  const [phase, setPhase] = useState<RoomPhase>("ask");
  const [picks, setPicks] = useState<string[]>([]);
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
  const active = sources.filter((s) => included.includes(s.id));
  const prompt = roomPrompt(phase, question, active, replies);
  const team = choices.filter((c) => picks.includes(c.key));
  const valid =
    question.trim() &&
    prompt.length <= maxRoomCharacters &&
    team.length > 0 &&
    team.length === picks.length &&
    (phase === "ask" || replies.length > 0);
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
  async function send() {
    if (!valid || !preview || lock.current) return;
    lock.current = true;
    setSending(true);
    setNotice("");
    try {
      const results = await Promise.allSettled(
        team.map(async ({ modelSelection }) => {
          const createdAt = new Date().toISOString();
          const result = await start({
            environmentId: project.environmentId,
            input: {
              threadId: newThreadId(),
              message: { messageId: newMessageId(), role: "user", text: prompt, attachments: [] },
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              bootstrap: {
                createThread: {
                  projectId: project.id,
                  title: question.trim().slice(0, 100),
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
        }),
      );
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
      setPicks([]);
      setReplies([]);
      setOffset(0);
      setPreview(false);
    } finally {
      lock.current = false;
      setSending(false);
    }
  }
  return (
    <div className="space-y-4 text-sm">
      {notice && (
        <p role="status" className="rounded-lg bg-muted p-3">
          {notice}
        </p>
      )}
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
            {prompt}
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
          <div className="grid gap-4 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap gap-1">
                {(["ask", "critique", "synthesis"] as const).map((id, i) => (
                  <Button
                    key={id}
                    variant={phase === id ? "default" : "outline"}
                    aria-pressed={phase === id}
                    onClick={() => setPhase(id)}
                  >
                    {[gt`Ask`, gt`Critique`, gt`Synthesize`][i]}
                  </Button>
                ))}
              </div>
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
              <Link to="/settings/providers" className="text-xs underline" onClick={close}>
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
              <div className="max-h-56 space-y-2 overflow-auto">
                {sources.map((s) => {
                  const match = quote ? s.text.indexOf(quote) : -1;
                  return (
                    <div key={s.id} className="border-t pt-2">
                      <label className="flex items-center gap-2 break-all">
                        <input
                          type="checkbox"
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
                          <T>Inspect excerpt</T>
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
            {phase !== "ask" && !replies.length && (
              <p className={subtle}>
                <T>Select replies below for this round.</T>
              </p>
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
                close={close}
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
  const [open, setOpen] = useState(false);
  const environment = usePrimaryEnvironmentId();
  const projects = useProjects().filter((p) => p.environmentId === environment);
  const [id, setId] = useState("");
  const project =
    projects.find((p) => p.id === id) ??
    (!id ? (projects.find((p) => p.title === "Research") ?? projects[0]) : undefined);
  return (
    <>
      <Button className="w-full justify-start" variant="ghost" onClick={() => setOpen(true)}>
        <OrbitIcon />
        <T>Research room</T>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>
              <T>Research room</T>
            </DialogTitle>
            <p className={subtle}>
              <T>
                Ask several models independently. Choose which answers to share for critique or
                synthesis.
              </T>
            </p>
          </DialogHeader>
          <DialogPanel>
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
            {project ? (
              <ProjectRoom
                key={project.environmentId + ":" + project.id}
                project={project}
                close={() => setOpen(false)}
              />
            ) : (
              <p>
                <T>Open a local project first.</T>
              </p>
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
