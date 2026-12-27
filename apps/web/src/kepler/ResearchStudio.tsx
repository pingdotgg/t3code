import { TeamPicker } from "./TeamPicker";
import { Link } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../threadRoutes";
import { useState, useRef } from "react";
import { T, useGT } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  firstGroupAnswer,
  maxRoomCharacters,
  modelName,
  sourceId,
} from "@t3tools/client-runtime/research-room";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import ChatMarkdown from "../components/ChatMarkdown";
import { primaryServerProvidersAtom } from "../state/server";
import { FileButton, StudyStatus, useTime } from "./StudyStatus";
import { draftFile, reviewFile, reviewsFile, wordCount } from "./studyData";
import { studyFile, useStudyFile } from "./studyFiles";
import { VersionsPanel } from "./VersionsPanel";
import { markdownFromWord } from "./wordFile";
import { useThreadProjection } from "../state/entities";
import { newThreadId } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { readPaper } from "./researchPapers";
import {
  analysis,
  approvable,
  checks,
  decide,
  editedSinceReview,
  isApproved,
  makeArchive,
  outlineFrom,
  outlines,
  plan,
  reviewChecks,
  scaffold,
  scan,
  tasks,
  type Destination,
  type Draft,
  type Job,
  type Stage,
  type StudioSource,
  type Study,
  type Task,
} from "./manuscriptWorkflow";

const box = "space-y-3 rounded-xl border p-3 min-w-0";
const field = "w-full rounded-lg border bg-background p-2";
const note = "text-xs text-muted-foreground break-words";
const now = () => new Date().toISOString();
type Props = {
  active: boolean;
  openSources: () => void;
  scope: string;
  project: EnvironmentProject;
  sources: StudioSource[];
  choices: Destination[];
  threads: EnvironmentThreadShell[];
  launch: (
    choice: Destination,
    id: ReturnType<typeof newThreadId>,
    message: string,
    name: string,
  ) => Promise<boolean>;
};
function Report({
  job,
  thread,
  study,
  locked,
  update,
}: {
  job: Job;
  locked: boolean;
  thread?: EnvironmentThreadShell | undefined;
  study: Study;
  update: (study: Study) => void;
}) {
  const gt = useGT();
  const time = useTime();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const projection = useThreadProjection(
    thread ? scopeThreadRef(thread.environmentId, thread.id) : null,
  )?.projection;
  const run = projection?.runs.find((r) => r.ordinal === 1);
  const reply = firstGroupAnswer(projection?.runs ?? [], projection?.messages ?? []);
  const [reason, setReason] = useState("");
  const [source, setSource] = useState("");
  const [quote, setQuote] = useState("");
  const entry = study.draft.sources.find((s) => s.id === source);
  const labels: Record<string, string> = {
    Resolved: gt`Fixed`,
    Declined: gt`No change needed`,
    Open: gt`Still open`,
  };
  const resolution = { review: job.id, source, quote, reason };
  return (
    <article className={box}>
      <strong>{job.role}</strong>
      {thread && (
        <Link
          className="ml-3 text-xs underline"
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
        >
          <T>Open chat</T>
        </Link>
      )}
      <p className={note}>
        {job.actual ?? job.label} ·{" "}
        {job.collected ? time(job.collected) : (run?.status ?? gt`Waiting or unavailable`)}
      </p>
      {job.unconfirmed && !run && (
        <p>
          <T>Launch unconfirmed. Check chats before retrying.</T>
        </p>
      )}
      {thread?.hasPendingApprovals && (
        <p>
          <T>Open this chat to review a tool request.</T>
        </p>
      )}
      <div className="max-h-96 overflow-auto">
        <ChatMarkdown
          text={job.answer ?? reply?.text ?? ""}
          cwd={undefined}
          isStreaming={!job.answer && Boolean(reply?.streaming)}
          className="text-sm"
        />
      </div>
      {!job.answer && (
        <Button
          disabled={run?.status !== "completed" || !reply?.text || reply.streaming}
          onClick={() => {
            if (!run || !reply) return;
            update({
              ...study,
              rounds: study.rounds.map((r) => ({
                ...r,
                jobs: r.jobs.map((j) =>
                  j.id !== job.id
                    ? j
                    : {
                        ...j,
                        answer: reply.text,
                        actual: modelName(providers, run.modelSelection),
                        collected: now(),
                      },
                ),
              })),
            });
          }}
        >
          <T>Record completed report</T>
        </Button>
      )}
      {study.decisions
        .filter((d) => d.review === job.id)
        .map((d) => (
          <p key={d.at} className="rounded-lg bg-muted p-2 text-sm break-words">
            <strong>{labels[d.action] ?? d.action}</strong> · {d.reason}
            {d.quote && <q className="block text-xs text-muted-foreground">{d.quote}</q>}
          </p>
        ))}
      {job.answer && !locked && (
        <details className="space-y-2">
          <summary className="cursor-pointer font-medium">
            <T>Respond to this report</T>
          </summary>
          <p className={note}>
            <T>
              Add one response per criticism, or one for the whole report. The latest response sets
              its status.
            </T>
          </p>
          <Textarea
            aria-label={gt`Your response`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={gt`What did you change, or why not?`}
          />
          {study.draft.sources.length > 0 && (
            <details className="space-y-2">
              <summary className="cursor-pointer text-xs">
                <T>Back it up with a quote (optional)</T>
              </summary>
              <select
                className={field}
                aria-label={gt`Supporting source`}
                value={source}
                onChange={(e) => {
                  setSource(e.target.value);
                  setQuote("");
                }}
              >
                <option value="">{gt`Choose a source`}</option>
                {study.draft.sources.map((s, i) => (
                  <option key={s.id} value={s.id}>
                    {sourceId(s, i)} · {s.title}
                  </option>
                ))}
              </select>
              <p className="max-h-36 overflow-auto whitespace-pre-wrap">{entry?.text}</p>
              <Input
                aria-label={gt`Exact quote`}
                value={quote}
                onChange={(e) => setQuote(e.target.value)}
                placeholder={gt`Exact quote, at least eight characters`}
              />
            </details>
          )}
          <div className="flex flex-wrap gap-2">
            {(["Resolved", "Declined", "Open"] as const).map((action) => (
              <Button
                key={action}
                variant="outline"
                disabled={!decide(study, { ...resolution, action, at: "" })}
                onClick={() => {
                  const next = decide(study, { ...resolution, action, at: now() });
                  if (!next) return;
                  update(next);
                  setReason("");
                  setQuote("");
                }}
              >
                {labels[action]}
              </Button>
            ))}
          </div>
        </details>
      )}
    </article>
  );
}
async function readStudyText(scope: string, f: File, artifact: boolean) {
  if (f.size > 64000000) throw new Error();
  const text = artifact
    ? await f.text()
    : /\.docx$/iu.test(f.name)
      ? await markdownFromWord(new Uint8Array(await f.arrayBuffer()))
      : /\.pdf$/iu.test(f.name)
        ? (await readPaper(scope, f)).pages.join("\n\n")
        : await f.text();
  if (!text.trim() || text.length > 500000) throw new Error();
  return text;
}

export function ResearchStudio({
  active,
  openSources,
  scope,
  project,
  sources,
  choices,
  threads,
  launch,
}: Props) {
  const gt = useGT();
  const time = useTime();
  const root = project.workspaceRoot;
  const book = useStudyFile(project, draftFile);
  const reviews = useStudyFile(project, reviewsFile);
  const latest = useStudyFile(project, reviewFile(reviews.value.items[0]?.id ?? "none"));
  const [notice, setNotice] = useState("");
  const [outline, setOutline] = useState("");
  const [step, setStep] = useState<"draft" | "review" | "export">("draft");
  const [selected, setSelected] = useState<string[]>([]);
  const [task, setTask] = useState<Task>("Review swarm");
  const [stage, setStage] = useState<Stage>("review");
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [by, setBy] = useState("");
  if (!active) return null;
  if ([book, reviews, latest].some((file) => file.status === "loading"))
    return (
      <div className="space-y-3">
        {[book, reviews, latest].map((item) => (
          <StudyStatus key={item.file.path} file={item.file} problem={item.problem} />
        ))}
        {!book.problem && !reviews.problem && !latest.problem && (
          <p role="status">
            <T>Opening your study…</T>
          </p>
        )}
      </div>
    );
  const draft = book.value;
  const study = latest.value;
  const approved = Boolean(study && isApproved(study, draft));
  const edited = Boolean(study && editedSinceReview(study, draft));
  const team = selected.flatMap((k) => choices.filter((c) => c.key === k));
  const jobs = plan(
    stage === "review" ? task : (study?.task ?? task),
    // Later stages judge the reports against the text their reviewers read.
    stage === "review" ? draft : (study?.draft ?? draft),
    team,
    stage,
    study && stage !== "review" ? study.rounds : [],
  );
  const fingerprint = JSON.stringify([stage, root, jobs]);
  const valid =
    jobs.length > 0 &&
    team.length === selected.length &&
    jobs.every((j) => j.prompt.length <= maxRoomCharacters) &&
    (stage === "review" ||
      Boolean(study && study.rounds.length === (stage === "synthesis" ? 1 : 2)));
  function edit(patch: Partial<Draft>) {
    setStage("review");
    setPreview("");
    void book.file.save({ ...draft, ...patch });
  }
  function update(next: Study) {
    void latest.file.save(next, true);
  }
  async function send() {
    if (lock.current || !valid || preview !== fingerprint) return;
    const ids = jobs.map(() => newThreadId());
    const round = {
      at: now(),
      stage,
      jobs: jobs.map(({ prompt: _, ...j }, i) => ({ ...j, id: ids[i]! })),
    };
    const next: Study =
      stage === "review"
        ? { id: ids[0]!, at: round.at, task, draft, rounds: [round], checked: [], decisions: [] }
        : { ...study!, checked: [], rounds: [...study!.rounds, round] };
    lock.current = true;
    setBusy(true);
    // Recorded before any chat starts, so a launched review is never missing from the study.
    const recorded =
      (await studyFile(project, reviewFile(next.id)).save(next, true)) &&
      (stage !== "review" ||
        (await reviews.file.save(
          { items: [{ id: next.id, at: next.at, task: next.task }, ...reviews.value.items] },
          true,
        )));
    if (!recorded) {
      lock.current = false;
      setBusy(false);
      setNotice(gt`Not sent, because the review could not be saved in the study folder.`);
      return;
    }
    setPreview("");
    const results = await Promise.allSettled(
      jobs.map(async (j, i) =>
        launch(
          team[i]!,
          ids[i]!,
          j.prompt,
          (j.label.split(" · ")[1] ?? j.label) +
            ": " +
            j.role +
            " · " +
            (draft.title || gt`Untitled study`),
        ),
      ),
    ).finally(() => {
      setBusy(false);
      lock.current = false;
      setStage("review");
    });
    if (results.some((r) => r.status === "rejected" || !r.value))
      setNotice(gt`One or more launches were not confirmed. Inspect chats before retrying.`);
  }
  async function file(f: File, artifact: boolean) {
    setBusy(true);
    try {
      const text = await readStudyText(scope, f, artifact);
      if (artifact) edit({ filename: f.name, artifact: text });
      else if (!draft.body || window.confirm(gt`Replace the current draft?`))
        edit({ body: text, title: draft.title || f.name.replace(/\.\w+$/u, "") });
    } catch {
      setNotice(gt`Cannot read file. Use Word, a searchable PDF or text up to 500,000 characters.`);
    }
    setBusy(false);
  }
  async function download() {
    try {
      const history = await Promise.all(
        reviews.value.items.map(async ({ id }) => {
          const file = studyFile(project, reviewFile(id));
          await file.load();
          return file.getSnapshot().value;
        }),
      );
      const blob = await makeArchive(
        draft,
        history.filter((item) => item !== null),
      );
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "Kepler-private-review.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch {
      setNotice(gt`Export failed. Try a secure local browser.`);
    }
  }
  const rows = scan(draft);
  const summary = analysis(draft.artifact);
  const attachable = sources.filter((s) => !draft.sources.some((item) => item.id === s.id));
  const issueNames = {
    unknown: gt`Unknown source`,
    number: gt`Check numbers`,
    direction: gt`Check direction or negation`,
    quote: gt`Quote mismatch`,
    weak: gt`Little wording in common`,
  };
  const reason = !draft.body.trim()
    ? gt`Add a manuscript or outline in Draft first.`
    : !team.length
      ? gt`Choose a reviewer to see a preview.`
      : team.length !== selected.length
        ? gt`Remove any unavailable reviewers.`
        : stage === "review" &&
            task === "Review swarm" &&
            new Set(team.map((t) => t.provider.driver)).size < 2
          ? gt`Choose models from two different providers, or use Audit my study for one reviewer.`
          : (stage === "verification" || task === "Verify all citations") &&
              !draft.sources.some((item) => item.text.trim())
            ? gt`Attach a passage or abstract in Draft. A citation alone has no text to check.`
            : task === "Reproduce my analysis" && !draft.artifact.trim()
              ? gt`In Draft, open Analysis input and add a CSV or analysis file.`
              : task === "Respond to reviewers" && !draft.notes.trim()
                ? gt`Paste the reviewer comments into the notes field in Draft.`
                : jobs.some((j) => j.prompt.length > maxRoomCharacters)
                  ? gt`Shorten your inputs to fit 80,000 characters per reviewer.`
                  : gt`Record all completed reports below before continuing.`;
  const headings = (outlines[draft.template as keyof typeof outlines] ?? "").split("|").join("\n");
  const words = wordCount(draft.body);
  const taskNames: Record<Task, string> = {
    "Review swarm": gt`Review swarm: several reviewers, one job each`,
    "Draft manuscript": gt`Draft manuscript from my notes`,
    "Audit my study": gt`Audit my study design`,
    "Verify all citations": gt`Verify all citations`,
    "Reproduce my analysis": gt`Reproduce my analysis`,
    "Prepare for submission": gt`Prepare for submission`,
    "Respond to reviewers": gt`Respond to reviewers`,
  };
  const stageNames: Record<Stage, string> = {
    review: gt`Review`,
    synthesis: gt`Combine the reports`,
    verification: gt`Check the disagreements`,
  };
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
        <div className="flex flex-wrap gap-1">
          {(["draft", "review", "export"] as const).map((id, i) => (
            <Button
              key={id}
              aria-pressed={step === id}
              variant={step === id ? "default" : "ghost"}
              onClick={() => setStep(id)}
            >
              {i + 1} · {[gt`Draft`, gt`Review`, gt`Export`][i]}
            </Button>
          ))}
        </div>
        <span className={note}>
          {words} <T>words</T> · {draft.sources.length} <T>sources</T> ·{" "}
          {book.problem
            ? gt`Not saved`
            : book.saving
              ? gt`Saving…`
              : gt`Saved in your study folder`}
        </span>
      </div>
      {notice && <p role="alert">{notice}</p>}
      {[book, reviews, latest].map((item) => (
        <StudyStatus key={item.file.path} file={item.file} problem={item.problem} />
      ))}
      {step === "draft" && (
        <>
          <div className="grid gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,2fr)]">
            <div className="min-w-0 space-y-3">
              <Input
                aria-label={gt`Study title`}
                value={draft.title}
                placeholder={gt`Study title`}
                onChange={(e) => edit({ title: e.target.value })}
              />
              <Textarea
                className="min-h-96"
                aria-label={gt`Manuscript text`}
                value={draft.body}
                onChange={(e) => edit({ body: e.target.value })}
                placeholder={gt`Write or paste your manuscript. Cite sources by their number, like [S1].`}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => setStep("review")}>
                  <T>Continue to review</T>
                </Button>
                <FileButton
                  accept=".docx,.pdf,.md,.txt"
                  label={gt`Import manuscript`}
                  choose={([f]) => f && void file(f, false)}
                >
                  <T>Import Word, PDF or text</T>
                </FileButton>
              </div>
              <details className={box}>
                <summary className="cursor-pointer font-medium">
                  <T>Start from a template</T>
                </summary>
                <select
                  className={field}
                  aria-label={gt`Manuscript template`}
                  value={draft.template}
                  onChange={(e) => {
                    edit({ template: e.target.value });
                    setOutline("");
                  }}
                >
                  {Object.keys(outlines).map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
                <Textarea
                  aria-label={gt`Headings`}
                  rows={6}
                  value={outline || headings}
                  onChange={(e) => setOutline(e.target.value)}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    disabled={!outline.trim() && !headings}
                    onClick={() => {
                      if (!draft.body || window.confirm(gt`Replace draft with these headings?`))
                        edit({ body: scaffold(outline.trim() || headings) });
                    }}
                  >
                    <T>Use template</T>
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => setOutline(outlineFrom(outline || draft.body))}
                  >
                    <T>Take headings from pasted text</T>
                  </Button>
                </div>
                <p className={note}>
                  <T>
                    Paste a paper you like above to copy its structure. Check the journal's current
                    instructions yourself.
                  </T>
                </p>
              </details>
              <details className={box}>
                <summary className="cursor-pointer font-medium">
                  <T>Notes and reviewer comments</T>
                </summary>
                <Textarea
                  aria-label={gt`Notes and reviewer comments`}
                  value={draft.notes}
                  onChange={(e) => edit({ notes: e.target.value })}
                  placeholder={gt`Author notes, journal requirements or reviewer comments`}
                />
                <label className={note}>
                  <T>Reporting checklist</T>
                  <select
                    className={field}
                    aria-label={gt`Reporting checklist`}
                    value={draft.guide}
                    onChange={(e) => edit({ guide: e.target.value as Draft["guide"] })}
                  >
                    {Object.keys(checks).map((g) => (
                      <option key={g}>{g}</option>
                    ))}
                  </select>
                </label>
              </details>
              <details className={box}>
                <summary className="cursor-pointer font-medium">
                  <T>Analysis data</T>
                  {draft.filename && " · " + draft.filename}
                </summary>
                <div className="flex flex-wrap gap-2">
                  <FileButton
                    accept=".csv,.txt,.py,.R"
                    label={gt`Analysis file`}
                    choose={([f]) => f && void file(f, true)}
                  >
                    <T>Add a CSV or script</T>
                  </FileButton>
                  {draft.artifact && (
                    <Button variant="ghost" onClick={() => edit({ artifact: "", filename: "" })}>
                      <T>Remove</T>
                    </Button>
                  )}
                </div>
                <p className={note}>
                  <T>
                    Kepler summarises simple CSV files. Scripts are shown to reviewers as text and
                    never run here.
                  </T>
                </p>
                {summary && (
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr>
                        {[
                          gt`Column`,
                          gt`Values`,
                          gt`Missing`,
                          gt`Mean`,
                          gt`Lowest`,
                          gt`Highest`,
                        ].map((label) => (
                          <th key={label} className="py-1 pr-2">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {summary.columns.map((c) => (
                        <tr key={c.name} className="border-t">
                          <td className="py-1 pr-2">{c.name}</td>
                          <td>{c.n}</td>
                          <td>{c.missing}</td>
                          <td>{Number(c.mean.toPrecision(6))}</td>
                          <td>{c.min}</td>
                          <td>{c.max}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </details>
              {rows.length > 0 && (
                <details className={box}>
                  <summary className="cursor-pointer font-medium">
                    <T>Citation check</T> · {rows.filter((r) => r.issues.length).length}/
                    {rows.length} <T>to look at</T>
                  </summary>
                  {rows.map((r) => (
                    <div key={r.position} className="border-t pt-2">
                      <strong>
                        {r.id} ·{" "}
                        {r.issues.map((issue) => issueNames[issue]).join(", ") ||
                          gt`No wording flags`}
                      </strong>
                      <p>{r.claim}</p>
                      <p className={note}>{r.passage}</p>
                    </div>
                  ))}
                </details>
              )}
            </div>
            <div className="min-w-0 space-y-4">
              <div className={box}>
                <VersionsPanel project={project} draft={draft} replace={(next) => edit(next)} />
              </div>
              <div className={box}>
                <strong>
                  <T>Sources for this manuscript</T>
                </strong>
                {draft.sources.map((s, i) => (
                  <div key={s.id} className="flex items-start justify-between gap-2 text-xs">
                    <span className="min-w-0 break-words">
                      <span className="font-medium">[{sourceId(s, i)}]</span> {s.title}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 underline"
                      onClick={() => {
                        if (window.confirm(gt`Remove this source from the manuscript?`))
                          edit({ sources: draft.sources.filter((item) => item.id !== s.id) });
                      }}
                    >
                      <T>Remove</T>
                    </button>
                  </div>
                ))}
                {attachable.length > 0 && (
                  <select
                    className={field}
                    aria-label={gt`Attach library source`}
                    value=""
                    onChange={(e) => {
                      const s = sources.find((item) => item.id === e.target.value);
                      if (s) edit({ sources: [...draft.sources, s] });
                    }}
                  >
                    <option value="">{gt`Attach library source`}</option>
                    {attachable.map((s, i) => (
                      <option value={s.id} key={s.id}>
                        {sourceId(s, i)} · {s.title}
                      </option>
                    ))}
                  </select>
                )}
                <Button variant="outline" onClick={openSources}>
                  <T>Find or import sources</T>
                </Button>
              </div>
            </div>
          </div>
        </>
      )}
      {step === "review" && (
        <>
          <div className={box}>
            <label className="block space-y-1 font-medium">
              <T>What do you need?</T>
              <select
                className={field}
                aria-label={gt`Review type`}
                value={task}
                onChange={(e) => {
                  setTask(e.target.value as Task);
                  setStage("review");
                  setPreview("");
                }}
              >
                {(Object.keys(tasks) as Task[]).map((t) => (
                  <option key={t} value={t}>
                    {taskNames[t]}
                  </option>
                ))}
              </select>
            </label>
            <TeamPicker review choices={choices} picks={selected} change={setSelected} />
            <p className={note}>
              <T>
                Each reviewer gets its own chat with access to this study folder. Usage charges may
                apply.
              </T>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={!valid} onClick={() => setPreview(fingerprint)}>
                <T>Check before sending</T>
                {stage !== "review" && " · " + stageNames[stage]}
              </Button>
              {study && study.rounds.length < 3 && stage === "review" && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setTask(study.task);
                    setStage(study.rounds.length === 1 ? "synthesis" : "verification");
                    setPreview("");
                  }}
                >
                  {stageNames[study.rounds.length === 1 ? "synthesis" : "verification"]}
                </Button>
              )}
              {stage !== "review" && (
                <Button variant="ghost" onClick={() => setStage("review")}>
                  <T>Start a new review instead</T>
                </Button>
              )}
            </div>
            {!valid && (
              <p role="status" className={note}>
                {reason}
              </p>
            )}
            {valid && preview === fingerprint && (
              <div>
                {jobs.map((j) => (
                  <div key={j.key}>
                    <strong>
                      {j.label} · {j.role}
                    </strong>
                    <pre className="max-h-52 overflow-auto whitespace-pre-wrap">{j.prompt}</pre>
                  </div>
                ))}
                <Button onClick={() => void send()}>
                  <T>Send to reviewers</T>
                </Button>
              </div>
            )}
          </div>
          {study && (
            <div className={box}>
              <strong>
                {taskNames[study.task]} · {time(study.at)}
              </strong>
              {edited && !approved && (
                <p className="rounded-lg bg-muted p-2 text-sm">
                  <T>
                    You have edited the draft since this review. The reports still count. Reread
                    your changes before you sign off, or start a new review for big ones.
                  </T>
                </p>
              )}
              {study.rounds.flatMap((r) =>
                r.jobs.map((j) => (
                  <Report
                    key={j.id}
                    job={j}
                    thread={threads.find((t) => t.id === j.id)}
                    study={study}
                    locked={approved}
                    update={update}
                  />
                )),
              )}
              {!approved && (
                <details className="space-y-2">
                  <summary className="cursor-pointer">
                    <T>Human sign-off</T>
                  </summary>
                  <p className={note}>
                    <T>
                      Respond to every report first. A review swarm also needs its reports combined
                      and checked. Your sign-off covers the draft exactly as it is now.
                    </T>
                  </p>
                  {reviewChecks(study, draft).map((c) => (
                    <label key={c} className="block">
                      <input
                        type="checkbox"
                        checked={study.checked.includes(c)}
                        onChange={(e) =>
                          update({
                            ...study,
                            checked: e.target.checked
                              ? [...study.checked, c]
                              : study.checked.filter((k) => k !== c),
                          })
                        }
                      />{" "}
                      {c}
                    </label>
                  ))}
                  <Input
                    value={by}
                    onChange={(e) => setBy(e.target.value)}
                    placeholder={gt`Reviewer name`}
                  />
                  <Button
                    disabled={!by.trim() || !approvable(study, draft)}
                    onClick={() =>
                      update({ ...study, approval: { by: by.trim(), at: now(), draft } })
                    }
                  >
                    <T>Approve this revision locally</T>
                  </Button>
                </details>
              )}
              {approved && study.approval && (
                <p className="font-medium">
                  <T>Signed off</T> · {study.approval.by} · {time(study.approval.at)}
                </p>
              )}
            </div>
          )}
          <Button variant="outline" onClick={() => setStep("export")}>
            <T>Continue to export</T>
          </Button>
        </>
      )}
      {step === "export" && (
        <>
          <p className={box}>
            {approved
              ? gt`You have signed off this exact draft.`
              : gt`This draft has no sign-off yet.`}
          </p>
          {reviews.value.items.length > 0 && (
            <div className={box}>
              <strong>
                <T>Review history</T>
              </strong>
              {reviews.value.items.map((item) => (
                <p key={item.id} className="text-sm">
                  {taskNames[item.task]} · {time(item.at)}
                </p>
              ))}
            </div>
          )}
          <Button onClick={() => void download()}>
            <T>Export private review ZIP</T>
          </Button>
          <p className={note}>
            <T>
              For a Word copy use Versions in Draft. The ZIP holds everything for your records:
              notes, reviews, sources and data. Check it before sharing. Nothing is published.
            </T>
          </p>
        </>
      )}
    </fieldset>
  );
}
