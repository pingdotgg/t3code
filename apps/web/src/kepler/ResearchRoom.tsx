import { openCommandPalette } from "../commandPaletteBus";
import { ResearchNavigation, type Area } from "./ResearchNavigation";
import { TeamPicker } from "./TeamPicker";
import { ResearchStudio } from "./ResearchStudio";
import { SourceShelf } from "./SourceShelf";
import { FileButton, StudyStatus } from "./StudyStatus";
import { RoomFile, useRoomFiles } from "./roomFiles";
import { discussionFile, shelfFile } from "./studyData";
import { useStudyFile } from "./studyFiles";
import ChatMarkdown from "../components/ChatMarkdown";
import type { StudioSource } from "./manuscriptWorkflow";
import { useLocalStorage } from "../hooks/useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  firstGroupAnswer,
  auditCitations,
  evidenceAtSend,
  maxRoomCharacters,
  modelName,
  roomChoices,
  roomPrompt,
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
import { newThreadId } from "../lib/utils";
import { useProjects, useThreadProjection, useVisibleThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { primaryServerProvidersAtom } from "../state/server";
import { useResearchLaunch } from "./useResearchLaunch";

import { buildThreadRouteParams } from "../threadRoutes";

import { Button } from "../components/ui/button";
import { useDeveloperTools } from "./useResearchTools";

import { useAtomCommand } from "../state/use-atom-command";
import { threadEnvironment } from "../state/threads";
import { Textarea } from "../components/ui/textarea";

const field = "w-full min-w-0 rounded-lg border bg-background px-2 py-2 text-sm";
const card = "min-w-0 rounded-xl border bg-background p-3 space-y-2";
const subtle = "text-xs leading-relaxed text-muted-foreground";

type Source = StudioSource;
const Composer = Schema.Struct({
  area: Schema.Literals(["chat", "sources", "studio"]),
  phase: Schema.Literals(["group", "ask", "verify", "critique", "synthesis"]),
  question: Schema.String,
  picks: Schema.NullOr(Schema.Array(Schema.String)),
  included: Schema.Array(Schema.String),
  files: Schema.optionalKey(Schema.Array(RoomFile)),
});
const emptyComposer: typeof Composer.Type = {
  area: "chat",
  phase: "group",
  question: "",
  picks: null,
  included: [],
};
function useParticipant(thread: EnvironmentThreadShell | undefined) {
  const providers = useAtomValue(primaryServerProvidersAtom);
  const projection = useThreadProjection(
    thread ? scopeThreadRef(thread.environmentId, thread.id) : null,
  )?.projection;
  if (!thread || !projection) return null;
  const run = projection.runs.find((r) => r.ordinal === 1);
  const answer = firstGroupAnswer(projection.runs, projection.messages);
  if (!answer?.text || answer.streaming || run?.status !== "completed") return null;
  return {
    title: modelName(providers, run.modelSelection),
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
  const name = modelName(useAtomValue(primaryServerProvidersAtom), model);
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
        <div className="max-h-96 overflow-auto">
          <ChatMarkdown
            text={answer.text}
            cwd={undefined}
            isStreaming={answer.streaming}
            className="text-sm"
          />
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
  const launch = useResearchLaunch(project);
  const threads = useVisibleThreadShells()
    .filter(
      (t) =>
        t.environmentId === project.environmentId && t.projectId === project.id && !t.delegatedFrom,
    )
    .sort((a, b) => (b.latestUserMessageAt ?? "").localeCompare(a.latestUserMessageAt ?? ""));
  const settle = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  // Kept on this device, so an unsent question survives opening a chat or reloading the page.
  const [composer, setComposer] = useLocalStorage(
    "kepler:composer:" + project.environmentId + ":" + project.id,
    emptyComposer,
    Composer,
  );
  const { area, phase, question, included } = composer;
  const patch = (next: Partial<typeof Composer.Type>) =>
    setComposer((previous) => ({ ...previous, ...next }));
  const setQuestion = (next: string) => patch({ question: next });
  const setPhase = (next: RoomPhase) => patch({ phase: next });
  const setPicks = (next: string[]) => patch({ picks: next });
  const setIncluded = (next: string[]) => patch({ included: next });
  function go(next: Area) {
    patch({ area: next });
    setNotice("");
    if (next !== "chat") setPreview(false);
  }
  const files = composer.files ?? [];
  const attached = useRoomFiles(project.environmentId, files, (change) =>
    setComposer((previous) => ({ ...previous, files: change(previous.files ?? []) })),
  );
  const [offset, setOffset] = useState(0);
  const talk = useStudyFile(project, discussionFile);
  const discussion = talk.value.current;
  const picks = composer.picks ?? discussion?.team ?? [];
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
        ...answers.map((answer) =>
          discussion.earlierNumbers
            ? { ...answer, title: answer.title + " (earlier source numbers)" }
            : answer,
        ),
      ]
    : [];
  const [partial, setPartial] = useState(false);
  const pending = phase === "group" && participants.length > answers.length;
  const [reviewed, setReviewed] = useState("");
  const [replies, setReplies] = useState<Source[]>([]);
  const shelfKey = "kepler:sources:v1:" + project.environmentId + ":" + project.id;
  const shelf = useStudyFile(project, shelfFile);
  const sources = shelf.value.items;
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
    talk.status === "ready" &&
    talk.problem !== "changed" &&
    question.trim() &&
    prompt.length <= maxRoomCharacters &&
    team.length > 0 &&
    team.length === picks.length &&
    !attached.uploading.length &&
    (phase !== "verify" || active.length > 0) &&
    (!preview || reviewed === prompt) &&
    (!pending || partial) &&
    (phase === "ask" || phase === "group" || replies.length > 0);
  async function send() {
    if (!valid || !preview || lock.current) return;
    const ids = team.map(() => newThreadId());
    lock.current = true;
    setSending(true);
    setNotice("");
    if (!(await attached.check())) {
      lock.current = false;
      setSending(false);
      setPreview(false);
      return;
    }
    const attachments = files.map(({ key: _, ...file }) => file);
    const results = await Promise.allSettled(
      team.map(async ({ modelSelection, label }, index) => {
        // The model goes first, since the sidebar cuts long titles off at the end.
        const model = label.split(" · ")[1] ?? label;
        return launch(
          { modelSelection },
          ids[index]!,
          prompt,
          model + ": " + question.trim(),
          attachments,
        );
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
        // Later rounds share this text, so it names the files those answers were based on.
        question:
          question.trim() +
          (files.length ? "\n\nAttached files: " + files.map((f) => f.name).join(", ") : ""),
        ids: ids.filter((_, i) => !failed.includes(team[i]!)),
        team: [...picks],
      };
      const saved = await talk.file.save({ current: next }, true);
      if (!saved)
        setNotice(gt`Sent, but the discussion is not saved in the study folder yet. See above.`);
      setTrimHistory(false);
      setQuestion("");
      setPartial(false);
      // Only the current round stays in the sidebar's main list. Older ones move to Settled.
      for (const thread of participants)
        if (thread && thread.latestRun?.status === "completed")
          void settle({
            environmentId: thread.environmentId,
            input: { threadId: thread.id },
          });
    } else if (phase !== "group") setPicks([]);
    setReplies([]);
    setOffset(0);
    setPreview(false);
  }
  return (
    <div className="space-y-4 text-sm">
      <ResearchNavigation area={area} change={go} count={sources.length} disabled={sending} />
      {notice && (
        <p role="status" className="rounded-lg bg-muted p-3">
          {notice}
        </p>
      )}
      <StudyStatus file={talk.file} problem={talk.problem} />
      <StudyStatus file={shelf.file} problem={shelf.problem} />
      <SourceShelf
        visible={area === "sources" && shelf.status === "ready"}
        shelfKey={shelfKey}
        shelf={shelf.value}
        change={(next) => void shelf.file.save(next, true)}
        included={[...included]}
        setIncluded={setIncluded}
        setNotice={setNotice}
        go={go}
      />
      <ResearchStudio
        active={area === "studio"}
        openSources={() => go("sources")}
        scope={shelfKey}
        project={project}
        sources={sources}
        choices={choices}
        threads={threads}
        launch={launch}
      />
      {area === "chat" &&
        (preview ? (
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
                {c.label}
                {c.provider.auth.endpoint ? " · " + c.provider.auth.endpoint : null}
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
            {files.length > 0 && (
              <p className="break-words">
                <T>Attached files</T>: {files.map((file) => file.name).join(", ")}
              </p>
            )}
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
                      void talk.file.save({ current: null }, true);
                      setTrimHistory(false);
                      setPartial(false);
                      setReplies([]);
                      setIncluded([]);
                      attached.remove(files);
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
                        <div className="border-b py-2" key={item.title + ":" + String(i)}>
                          <strong>{item.title}</strong>
                          <ChatMarkdown text={item.text} cwd={undefined} className="text-sm" />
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
              <div
                className={card}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes("Files")) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (!e.dataTransfer.files.length) return;
                  e.preventDefault();
                  attached.add([...e.dataTransfer.files]);
                }}
              >
                <h2 className="text-base font-semibold">
                  {phase === "group" && discussion
                    ? gt`Continue the discussion`
                    : gt`What are you investigating?`}
                </h2>
                <div className="flex flex-wrap gap-1">
                  {(["group", "ask", "critique", "synthesis", "verify"] as const)
                    .slice(
                      0,
                      threads.length || replies.length || (phase !== "ask" && phase !== "group")
                        ? 5
                        : 2,
                    )
                    .map((id, i) => (
                      <Button
                        key={id}
                        variant={phase === id ? "default" : "outline"}
                        aria-pressed={phase === id}
                        onClick={() => setPhase(id)}
                      >
                        {
                          [
                            gt`Group chat`,
                            gt`Independent answers`,
                            gt`Critique`,
                            gt`Synthesize`,
                            gt`Verify`,
                          ][i]
                        }
                      </Button>
                    ))}
                </div>
                <p className={subtle}>
                  {phase === "group"
                    ? gt`Each follow-up shares earlier questions and completed replies with the selected team.`
                    : phase === "ask"
                      ? gt`Each assistant gets your question separately, without the group history.`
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
                {!question && !discussion && (phase === "group" || phase === "ask") && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      onClick={() =>
                        setQuestion(
                          gt`Help me turn this topic into a testable research question. Ask about my population, comparison and outcome first.`,
                        )
                      }
                    >
                      <T>Plan a study</T>
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() =>
                        setQuestion(
                          gt`Help me design a literature search. Ask about my topic, then suggest keywords, databases and inclusion criteria.`,
                        )
                      }
                    >
                      <T>Plan a search</T>
                    </Button>
                    {active.length > 0 && (
                      <Button
                        variant="outline"
                        onClick={() =>
                          setQuestion(
                            gt`Compare the attached sources. For each claim quote the supporting passage, identify conflicts and flag missing evidence.`,
                          )
                        }
                      >
                        <T>Compare evidence</T>
                      </Button>
                    )}
                  </div>
                )}
                <Textarea
                  className="min-h-32"
                  aria-label={gt`Research question`}
                  rows={4}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder={gt`Type your research question…`}
                />
                <div className="flex flex-wrap gap-2">
                  <FileButton multiple label={gt`Add files`} choose={attached.add}>
                    <T>Add files</T>
                  </FileButton>
                  <Button variant="outline" onClick={() => go("sources")}>
                    {active.length
                      ? gt`Selected excerpts` + " · " + active.length
                      : gt`Add sources`}
                  </Button>
                  {active.map((item) => (
                    <button
                      type="button"
                      className="max-w-56 truncate rounded-lg bg-muted px-2 text-xs"
                      key={item.id}
                      onClick={() => setIncluded(included.filter((id) => id !== item.id))}
                    >
                      × S{item.ref} {item.title}
                    </button>
                  ))}
                  {files.map((file) => (
                    <button
                      type="button"
                      className="max-w-56 truncate rounded-lg bg-muted px-2 text-xs"
                      key={file.key}
                      onClick={() => attached.remove([file])}
                    >
                      × {file.name}
                    </button>
                  ))}
                  {attached.uploading.map((file) => (
                    <span className="max-w-56 truncate px-2 py-2 text-xs" key={file.key}>
                      <T>Uploading</T> {file.name}
                    </span>
                  ))}
                </div>
                {attached.problem && <p role="alert">{attached.problem}</p>}
                {files.length > 0 && (
                  <p className={subtle}>
                    <T>
                      Every selected assistant gets these files, and they stay attached for
                      follow-ups. Remove the ones you no longer need.
                    </T>
                  </p>
                )}
              </div>
              <div className={choices.length ? card : card + " order-first md:order-last"}>
                <TeamPicker choices={choices} picks={[...picks]} change={setPicks} />
                <p className={subtle}>
                  <T>You will see the full message and recipients before sending.</T>
                </p>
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
              <div className="flex flex-wrap items-center gap-3">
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
                <span className={subtle} role="status">
                  {!question.trim()
                    ? gt`Enter a question.`
                    : !team.length
                      ? gt`Choose who should answer.`
                      : team.length !== picks.length
                        ? gt`Remove unavailable models.`
                        : phase === "verify" && !active.length
                          ? gt`Choose an excerpt in Sources.`
                          : pending && !partial
                            ? gt`Waiting for replies.`
                            : null}
                </span>
              </div>
            </div>
            {threads.length > 0 && (
              <>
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
          </>
        ))}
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
    <section className="mx-auto w-full max-w-6xl space-y-4 px-4 pt-3 pb-16 md:px-10">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium tracking-wide text-muted-foreground">
            <OrbitIcon size={18} /> <T>Kepler</T>
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">
            <T>Research room</T>
          </h1>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-80">
          <span className="text-sm text-muted-foreground">
            <T>Study</T>
          </span>
          <select
            className={field}
            aria-label={gt`Research project`}
            value={project?.id ?? ""}
            onChange={(e) => setId(e.target.value)}
          >
            {!project && <option value="">{gt`Select a project`}</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.isScratch ? gt`Personal workspace` : p.title}
              </option>
            ))}
          </select>
          <Button variant="outline" onClick={() => openCommandPalette({ open: "add-project" })}>
            <T>Add folder</T>
          </Button>
        </div>
      </div>
      {project ? (
        <ProjectRoom key={project.environmentId + ":" + project.id} project={project} />
      ) : (
        <p>
          <T>Open a local project first.</T>
        </p>
      )}
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={developer}
          onChange={(e) => setDeveloper(e.target.checked)}
        />
        <T>Show developer tools</T>
      </label>
    </section>
  );
}
