import { TeamPicker } from "./TeamPicker";
import { Link } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../threadRoutes";
import { useState, useRef } from "react";
import { T, useGT } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { firstGroupAnswer, maxRoomCharacters } from "@t3tools/client-runtime/research-room";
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
  loadBook,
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
  type Notebook,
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
  root: string;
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
  update,
}: {
  job: Job;
  thread?: EnvironmentThreadShell | undefined;
  study: Study;
  update: (study: Study) => void;
}) {
  const gt = useGT();
  const projection = useThreadProjection(
    thread ? scopeThreadRef(thread.environmentId, thread.id) : null,
  )?.projection;
  const run = projection?.runs.find((r) => r.ordinal === 1);
  const reply = firstGroupAnswer(projection?.runs ?? [], projection?.messages ?? []);
  const [reason, setReason] = useState("");
  const [source, setSource] = useState("");
  const [quote, setQuote] = useState("");
  const entry = study.draft.sources.find((s) => s.id === source);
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
        {job.actual ?? job.label} · {job.collected ?? run?.status ?? gt`Waiting or unavailable`}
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
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words">
        {job.answer ?? reply?.text}
      </pre>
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
                        actual: run.modelSelection.instanceId + " / " + run.modelSelection.model,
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
          <p key={d.at}>
            {d.action} · {d.reason} · {d.quote}
          </p>
        ))}
      {job.answer && !study.approval && (
        <details className="space-y-2">
          <summary className="cursor-pointer">
            <T>Resolve or flag criticisms</T>
          </summary>
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={gt`Address each issue and explain your decision`}
          />
          <select
            className={field}
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setQuote("");
            }}
          >
            <option value="">{gt`Choose supporting evidence`}</option>
            {study.draft.sources.map((s, i) => (
              <option key={s.id} value={s.id}>
                S{i + 1} · {s.title}
              </option>
            ))}
          </select>
          <p className="max-h-36 overflow-auto whitespace-pre-wrap">{entry?.text}</p>
          <Input
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
            placeholder={gt`Exact quote, at least eight characters`}
          />
          {["Open", "Resolved"].map((action) => (
            <Button
              key={action}
              variant="outline"
              disabled={!decide(study, { ...resolution, action, at: "" })}
              onClick={() => {
                const next = decide(study, { ...resolution, action, at: now() });
                if (next) update(next);
              }}
            >
              {action}
            </Button>
          ))}
        </details>
      )}
    </article>
  );
}
async function readStudyText(scope: string, f: File, artifact: boolean) {
  if (f.size > 64000000) throw new Error();
  const text =
    !artifact && /\.pdf$/iu.test(f.name)
      ? (await readPaper(scope, f)).pages.join("\n\n")
      : await f.text();
  if (!text.trim() || text.length > 500000) throw new Error();
  return text;
}

export function ResearchStudio({
  active,
  openSources,
  scope,
  root,
  sources,
  choices,
  threads,
  launch,
}: Props) {
  const gt = useGT();
  const key = scope + ":studio:1";
  const [book, setBook] = useState(() => loadBook(key));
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
  if (!book)
    return (
      <p role="alert">
        <T>Studio storage unavailable. Existing records were left untouched.</T>
      </p>
    );
  const { draft, history } = book;
  const study = history[0];
  const current =
    study && JSON.stringify(study.draft) === JSON.stringify(draft) ? study : undefined;
  const team = selected.flatMap((k) => choices.filter((c) => c.key === k));
  const jobs = plan(
    stage === "review" ? task : (current?.task ?? task),
    draft,
    team,
    stage,
    current && stage !== "review" ? current.rounds : [],
  );
  const fingerprint = JSON.stringify([stage, root, jobs]);
  const valid =
    jobs.length > 0 &&
    team.length === selected.length &&
    jobs.every((j) => j.prompt.length <= maxRoomCharacters) &&
    (stage === "review" ||
      Boolean(
        current && !current.approval && current.rounds.length === (stage === "synthesis" ? 1 : 2),
      ));
  function save(next: Notebook) {
    try {
      if (JSON.stringify(loadBook(key)) !== JSON.stringify(book)) {
        setNotice(gt`Another tab changed this study. Reopen before editing.`);
        return false;
      }
      localStorage.setItem(key, JSON.stringify(next));
      setBook(next);
      setNotice("");
      setPreview("");
      return true;
    } catch {
      setNotice(gt`Storage full. Change not saved. Export a backup before continuing.`);
      return false;
    }
  }
  function edit(patch: Partial<Draft>) {
    setStage("review");
    save({ draft: { ...draft, ...patch }, history });
  }
  function update(next: Study) {
    save({ draft, history: [next, ...history.slice(1)] });
  }
  async function send() {
    if (lock.current || !valid || preview !== fingerprint) return;
    const ids = jobs.map(() => newThreadId());
    const round = { at: now(), stage, jobs: jobs.map((j, i) => ({ ...j, id: ids[i]! })) };
    const next: Study =
      stage === "review"
        ? { id: ids[0]!, at: round.at, task, draft, rounds: [round], checked: [], decisions: [] }
        : { ...current!, checked: [], rounds: [...current!.rounds, round] };
    if (!save({ draft, history: [next, ...history.slice(stage === "review" ? 0 : 1)] })) return;
    lock.current = true;
    setBusy(true);
    const results = await Promise.allSettled(
      jobs.map(async (j, i) => launch(team[i]!, ids[i]!, j.prompt, j.role + " · " + draft.title)),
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
        edit({ body: text, title: f.name });
    } catch {
      setNotice(gt`Cannot read file. Use searchable PDF or text up to 500,000 characters.`);
    }
    setBusy(false);
  }
  async function download() {
    try {
      const blob = await makeArchive(draft, history);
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
  const words = draft.body.trim() ? draft.body.trim().split(/\s+/u).length : 0;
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
          {words} <T>words</T> · {draft.sources.length} <T>sources</T>
        </span>
      </div>
      {notice && <p role="alert">{notice}</p>}
      {step === "draft" && (
        <>
          <p className={note}>
            <T>
              Saved locally in this profile. Use a dedicated project folder. Export regularly to
              keep an independent copy.
            </T>
          </p>
          <div className="grid gap-3 lg:grid-cols-[3fr_2fr]">
            <div className="min-w-0 space-y-2">
              <Input
                aria-label={gt`Study title`}
                value={draft.title}
                placeholder={gt`Study title`}
                onChange={(e) => edit({ title: e.target.value })}
              />
              <label className={note}>
                <T>Import manuscript</T>
                <input
                  className="block max-w-full"
                  type="file"
                  accept=".pdf,.md,.txt"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void file(f, false);
                  }}
                />
              </label>
              <Textarea
                className="min-h-72"
                aria-label={gt`Manuscript text`}
                value={draft.body}
                onChange={(e) => edit({ body: e.target.value })}
                placeholder={gt`Paste your manuscript. Cite attached sources as [S1], [S2]…`}
              />
              <Textarea
                aria-label={gt`Notes and reviewer comments`}
                value={draft.notes}
                onChange={(e) => edit({ notes: e.target.value })}
                placeholder={gt`Author notes, journal requirements or reviewer comments`}
              />
              <details className={box}>
                <summary className="cursor-pointer">
                  <T>Analysis input</T> · {draft.filename}
                </summary>
                <input
                  type="file"
                  accept=".csv,.txt,.py,.R"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void file(f, true);
                  }}
                />
                <p className={note}>
                  <T>
                    Simple unquoted CSV only for local summaries. Blank values excluded. Scripts are
                    shared as text and never run by this control.
                  </T>
                </p>
                <pre className="max-h-40 overflow-auto">
                  {JSON.stringify(analysis(draft.artifact), null, 2)}
                </pre>
                <Button variant="outline" onClick={() => edit({ artifact: "", filename: "" })}>
                  <T>Remove input</T>
                </Button>
              </details>
            </div>
            <div className={box}>
              <strong>
                <T>Structure</T>
              </strong>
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
              <Button variant="outline" onClick={() => setOutline(headings)}>
                <T>Edit template headings</T>
              </Button>
              <Textarea
                value={outline}
                onChange={(e) => setOutline(e.target.value)}
                placeholder={gt`Paste a reference paper here or edit the outline`}
              />
              <Button
                variant="outline"
                onClick={() => setOutline(outlineFrom(outline || draft.body))}
              >
                <T>Extract headings only</T>
              </Button>
              <Button
                disabled={!outline.trim() && !headings}
                onClick={() => {
                  if (!draft.body || window.confirm(gt`Replace draft with these headings?`))
                    edit({ body: scaffold(outline.trim() || headings) });
                }}
              >
                {outline.trim() ? gt`Use outline` : gt`Use template`}
              </Button>
              <p className={note}>
                <T>
                  Check headings for stray prose. Journal starters and short reporting prompts
                  require checking against current official guidance.
                </T>
              </p>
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
              <strong>
                <T>Attached evidence</T>
              </strong>
              <p className={note}>
                <T>
                  Use Sources to save papers first. Removing a source renumbers citations. Check all
                  markers again.
                </T>
              </p>
              {draft.sources.map((s, i) => (
                <button
                  type="button"
                  className="block text-left text-xs break-all"
                  key={s.id}
                  onClick={() => {
                    if (window.confirm(gt`Remove and renumber references?`))
                      edit({ sources: draft.sources.filter((item) => item.id !== s.id) });
                  }}
                >
                  − [S{i + 1}] {s.title}
                </button>
              ))}
              <select
                className={field}
                value=""
                onChange={(e) => {
                  const s = sources.find((item) => item.id === e.target.value);
                  if (s) edit({ sources: [...draft.sources, s] });
                }}
              >
                <option value="">{gt`Attach library source`}</option>
                {sources
                  .filter((s) => !draft.sources.some((item) => item.id === s.id))
                  .map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.title}
                    </option>
                  ))}
              </select>
              <Button variant="outline" onClick={openSources}>
                <T>Find or import sources</T>
              </Button>
            </div>
          </div>
          <details className={box}>
            <summary className="cursor-pointer">
              <T>Citation scan</T> · {rows.length} <T>matches, first 100 S markers only</T>
            </summary>
            {rows.map((r) => (
              <div key={r.position}>
                <strong>
                  {r.id} · {r.issues.join(", ") || gt`No automatic flags. Verify manually.`}
                </strong>
                <p>{r.claim}</p>
                <p className={note}>{r.passage}</p>
              </div>
            ))}
          </details>
          <Button onClick={() => setStep("review")}>
            <T>Continue to review</T>
          </Button>
        </>
      )}
      {step === "review" && (
        <>
          <div className={box}>
            <strong>
              <T>Research workflows</T>
            </strong>
            <div className="flex flex-wrap gap-1">
              {(Object.keys(tasks) as Task[]).map((t) => (
                <Button
                  key={t}
                  variant={task === t && stage === "review" ? "default" : "outline"}
                  onClick={() => {
                    setTask(t);
                    setStage("review");
                    setPreview("");
                  }}
                >
                  {t}
                </Button>
              ))}
            </div>
            <TeamPicker review choices={choices} picks={selected} change={setSelected} />
            <p className={note}>
              <T>
                Each model gets its own chat with project access. Usage charges may apply. The first
                reviewer handles consolidation and verification.
              </T>{" "}
              {root}
            </p>
            {current && !current.approval && current.rounds.length < 3 && (
              <Button
                variant="outline"
                onClick={() => {
                  setTask(current.task);
                  setStage(current.rounds.length === 1 ? "synthesis" : "verification");
                  setPreview("");
                }}
              >
                {current.rounds.length === 1 ? gt`Consolidate reports` : gt`Verify disagreements`}
              </Button>
            )}
            <Button disabled={!valid} onClick={() => setPreview(fingerprint)}>
              <T>Preview</T> · {stage}
            </Button>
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
                  <T>Launch supervised chats</T>
                </Button>
              </div>
            )}
          </div>
          {study && (
            <div className={box}>
              <strong>
                {study.task} · {study.at}
              </strong>
              {!current && (
                <p>
                  <T>Draft changed. These reports apply to the previous snapshot.</T>
                </p>
              )}
              {study.rounds.flatMap((r) =>
                r.jobs.map((j) => (
                  <Report
                    key={j.id}
                    job={j}
                    thread={threads.find((t) => t.id === j.id)}
                    study={study}
                    update={update}
                  />
                )),
              )}
              {current && !study.approval && (
                <details className="space-y-2">
                  <summary className="cursor-pointer">
                    <T>Human sign-off</T>
                  </summary>
                  <p className={note}>
                    <T>
                      Resolve each report with evidence. Swarms require consolidation and
                      verification. Approval records your judgment on this revision only.
                    </T>
                  </p>
                  {reviewChecks(study).map((c) => (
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
                    disabled={!by.trim() || !approvable(study)}
                    onClick={() => update({ ...study, approval: { by, at: now() } })}
                  >
                    <T>Approve this revision locally</T>
                  </Button>
                </details>
              )}
              {study.approval && (
                <p>
                  {study.approval.by} · {study.approval.at}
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
            {current?.approval
              ? gt`Local approval recorded for this revision.`
              : gt`Draft only. No human approval recorded for this revision.`}
          </p>
          <details>
            <summary className="cursor-pointer">
              <T>Review history</T> · {history.length}
            </summary>
            {history.map((h) => (
              <details key={h.id}>
                <summary className="cursor-pointer">
                  {h.at} · {h.task}
                </summary>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap">
                  {JSON.stringify(h, null, 2)}
                </pre>
              </details>
            ))}
          </details>
          <Button onClick={() => void download()}>
            <T>Export private review ZIP</T>
          </Button>
          <p className={note}>
            <T>
              Includes notes, history, source excerpts, analysis input and any Zenodo version plan.
              Review contents before sharing. Nothing is published.
            </T>
          </p>
        </>
      )}
    </fieldset>
  );
}
