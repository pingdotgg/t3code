// Plain Node code with no T3 or Effect import, so the web contract test can run it against
// `apps/web/src/factory/types.ts`, the schema of what `buildStatus` returns.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a workflow file runs outside the repo, with Node alone.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ciFromStatusCheckRollup, deriveMergeQueue, parseLatestGateComment } from "./pr-gates.ts";
import { collectOtherMacs } from "./macs-wire.ts";
import { deriveSeats } from "./seats.ts";
import { readProjectHealth, type ProjectHealth } from "./project-health.ts";
import { readWorkerList, workerFlag, type WorkerRow } from "./worker-health.ts";
import { deriveJobCrew, deriveJobProject, deriveJobRunKey, deriveJobSeat } from "./job-facts.ts";
import { collectParity, readInstall, type InstallReader, type ParitySnapshot } from "./parity.ts";

export const MAX_STATUS_BYTES = 64 * 1024;
export const PROBE_EVERY_MS = 15 * 60_000;

const DAY_MS = 24 * 60 * 60_000;
const MERGED_FOR_MS = 14 * DAY_MS;
const MAX_PROJECTS = 12;
const MAX_MACS = 3;
const MAX_MESSAGE = 280;

const ERROR_CATEGORIES = [
  "not-installed",
  "not-configured",
  "bad-config",
  "needs-sign-in",
  "timeout",
  "too-large",
  "bad-output",
  "failed",
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

type Failed = { readonly ok: false; readonly errorCategory: ErrorCategory };
type Reading<A> = { readonly ok: true; readonly value: A } | Failed;
type Row = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null;
const failed = (errorCategory: ErrorCategory): Failed => ({ ok: false, errorCategory });

// Scrubbing

const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [^-]*-----[\s\S]*?(?:-----END [^-]*-----|$)/g, "[redacted]"],
  // The credentials and the query of an address, where sign-in codes travel.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#"']*)[?#][^\s"']*/gi, "$1"],
  // The path of a webhook is its password: all of it in an address, else what is no file name.
  [/(:\/\/[^\s"']*?\/(?:services|hooks|webhooks)\/)[^\s"']+/gi, "$1[redacted]"],
  [
    /(\/(?:services|hooks|webhooks)\/)(?=[^\s"']*\d)(?![^\s"']*\.[a-z]{1,5}\b)[^\s"']+/gi,
    "$1[redacted]",
  ],
  // A header names its scheme before the secret, and the scheme can be any word.
  [/authorization["']? ?[:=] ?["']?[\w-]+ [^\s"',;]+/gi, "[redacted]"],
  [/\b(?:bearer|basic)\s+[^\s"',;]+/gi, "[redacted]"],
  [
    /(?:api[_-]?key|keys?(?![a-z])|token|secret|passw(?:or)?d|pwd|credential|authorization|cookie)[\w-]{0,60}["']? ?[:=] ?(?:"[^"]*"|'[^']*'|[^\s"',;]+)/gi,
    "[redacted]",
  ],
  [
    /\b(?:(?:sk|pk|rk|xai|xox[a-z]|glpat)[-_]|(?:gh[a-z]|github_pat|npm|hf|gsk)_)[\w-]{8,}/gi,
    "[redacted]",
  ],
  [/\b(?:AKIA|ASIA|AIza)[\w-]{12,}/g, "[redacted]"],
  [/\beyJ[\w-]+(?:\.[\w-]+)*/g, "[redacted]"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/(?:\/Users|\/home)\/[^\s/"']+/g, "~"],
  [/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b(?:ctx|task|run|term|msg)_(?=\w*\d)\w{4,}/gi, "[id]"],
  // Anything else long, unbroken and mixed is more likely a key than a word.
  [/(?=[A-Za-z0-9+_=]*\d)(?=[A-Za-z0-9+_=]*[A-Za-z])[A-Za-z0-9+_=]{28,}/g, "[redacted]"],
];

/** `value` as one line of at most `max` characters, without secrets, ids or home folders. */
export const scrub = (value: unknown, max: number): string => {
  if (typeof value !== "string") return "";
  // One line first, so that spacing or terminal colours cannot hide a key from the patterns.
  const line = value
    .slice(0, 4_000)
    .replace(/\u001b\[[0-9;?]*[a-z]/gi, "")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ");
  // Cut only after the replacements, or half a key would pass for a word.
  const clean = SECRETS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    line,
  ).trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`;
};

const orNull = (text: string) => (text === "" ? null : text);
/** A short hash of an internal id: it names the row again in the next reading and opens nothing. */
const keyOf = (id: unknown) =>
  NodeCrypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12);
const oneOf = <const A extends string>(allowed: ReadonlyArray<A>, value: unknown) =>
  allowed.find((word) => word === value) ?? ("unknown" as const);
/** The last moment a `Date` can hold. */
const LATEST_DATE = 8_640_000_000_000_000;
const instant = (value: unknown) => {
  const at = typeof value === "string" ? Date.parse(value) : Number(value);
  return at > 0 && at <= LATEST_DATE ? Math.trunc(at) : 0;
};
const waveOf = (text: unknown) => {
  const found = /\bwave[-_ ]?(\d{1,2})(?!\d)/i.exec(typeof text === "string" ? text : "");
  return found === null ? null : Number(found[1]);
};

// Config

export type FactoryProject = {
  readonly key: string;
  readonly name: string;
  readonly repo: string;
  readonly root?: string;
};

const PROJECT_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/i;
// The owner starts with a letter or digit, so a name can never be read as a flag of `gh`.
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i;

export interface FactoryConfig {
  readonly mac: string;
  readonly projects: ReadonlyArray<FactoryProject>;
}

/** `~/.infinitearch/factory/projects.json`. One bad entry refuses the file, so a typo is seen. */
export const parseFactoryConfig = (text: string): Reading<FactoryConfig> => {
  let config: { readonly mac?: unknown; readonly projects?: unknown } | null;
  try {
    config = JSON.parse(text);
  } catch {
    return failed("bad-config");
  }
  if (!Array.isArray(config?.projects) || config.projects.length > MAX_PROJECTS) {
    return failed("bad-config");
  }
  const projects: Array<FactoryProject> = [];
  for (const entry of config.projects as ReadonlyArray<Row | null>) {
    const { key, name, repo, root } = entry ?? {};
    if (typeof key !== "string" || typeof repo !== "string") return failed("bad-config");
    // `$` also matches before a final line break.
    if (!PROJECT_KEY.test(key) || !REPO.test(repo) || /\s/.test(key + repo)) {
      return failed("bad-config");
    }
    if (projects.some((project) => project.key === key)) return failed("bad-config");
    if (
      root !== undefined &&
      (typeof root !== "string" || !PROJECT_KEY.test(root) || /\s/.test(root))
    ) {
      return failed("bad-config");
    }
    projects.push({
      key,
      name: scrub(name, 60) || key,
      repo,
      ...(root === undefined ? {} : { root }),
    });
  }
  return { ok: true, value: { mac: scrub(config.mac, 40) || "This Mac", projects } };
};

// The document

export interface RawPullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly isDraft?: boolean;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly headRefName: string;
  readonly comments?: ReadonlyArray<unknown>;
  readonly statusCheckRollup?: unknown;
}

type SourceHealth = {
  readonly ok: boolean;
  readonly at: number;
  readonly errorCategory: ErrorCategory | null;
};

const health = (reading: Reading<unknown>, at: number): SourceHealth => ({
  ok: reading.ok,
  at,
  errorCategory: reading.ok ? null : reading.errorCategory,
});
const rowsOf = <A>(reading: Reading<ReadonlyArray<A>>) => (reading.ok ? reading.value : []);

const REF = /^refs\/heads\//;

/**
 * Where a worktree id such as `<repo id>::…/workspaces/<project>/<worktree>` points. Orca's list
 * gives the label that agents carry too, and the branch. It drops a worktree once that is removed,
 * and then only the folders are left to go by.
 */
const placeOf = (
  id: unknown,
  worktrees: ReadonlyMap<unknown, Row>,
  projects: ReadonlyArray<FactoryProject>,
) => {
  const listed = worktrees.get(id);
  const path = typeof id === "string" ? id.split("::")[1] : undefined;
  // Scrubbed whole, so a home folder is gone before its name could pass for a project.
  const folders = scrub(path, 1_000)
    .split(/[/\\]/)
    .filter((folder) => folder !== "" && folder !== "~");
  const folder = folders.at(-1);
  const branch = scrub(String(listed?.branch ?? "").replace(REF, ""), 80);
  return {
    project: projectOf(listed?.isMainWorktree === true ? folder : folders.at(-2), projects),
    worktree: orNull(scrub(listed?.displayName, 60) || scrub(folder, 60)),
    ...(branch === "" ? {} : { branch }),
  };
};
const projectOf = (folder: unknown, projects: ReadonlyArray<FactoryProject>) => {
  if (typeof folder !== "string") return null;
  const name = folder.toLowerCase();
  const known = projects.find(
    ({ key, repo }) => key.toLowerCase() === name || repo.toLowerCase().endsWith(`/${name}`),
  );
  return known?.key ?? orNull(scrub(folder, 60));
};

const AGENT_STATES = ["working", "blocked", "waiting", "done"] as const;

const agentRow = (row: Row, projects: ReadonlyArray<FactoryProject>) => ({
  key: keyOf(row.orcaSessionId ?? row.paneKey),
  kind: oneOf(["chat", "terminal"], row.kind),
  crew: orNull(scrub(row.agent, 40)),
  state: oneOf(AGENT_STATES, row.state),
  project: projectOf(row.repo, projects),
  worktree: orNull(scrub(row.workspace, 60)),
  title: scrub(row.title, 120),
  lastAssistantMessage: orNull(scrub(row.lastAssistantMessage, MAX_MESSAGE)),
  updatedAt: instant(row.updatedAt),
});

/** The parts read of a `worker-list --full` row. Orca forgets most of them once a worker ends. */
export interface RawWorker extends WorkerRow {
  readonly dispatchId?: unknown;
  readonly runId?: unknown;
  readonly title?: unknown;
  readonly displayName?: unknown;
  readonly agentId?: unknown;
  readonly workerState?: unknown;
  readonly resource?: { readonly worktreeId?: unknown } | null | undefined;
  readonly projection?:
    | {
        readonly outcome?: unknown;
        readonly provider?: { readonly id?: unknown; readonly model?: unknown } | null | undefined;
        readonly workspace?: { readonly id?: unknown } | null | undefined;
        readonly stage?: { readonly modelWait?: { readonly since?: unknown } } | undefined;
        readonly liveness?: { readonly verdict?: unknown; readonly reason?: unknown } | undefined;
        readonly evidence?: { readonly lastObservedAt?: unknown } | undefined;
        readonly attention?: { readonly categories?: unknown } | undefined;
      }
    | undefined;
}

// These say how a worker stands and ask nothing of anyone.
const DESCRIPTIVE: ReadonlyArray<unknown> = ["root_completion", "stale"];

const stageOf = (row: RawWorker, waitsOnPerson: boolean) => {
  const { workerState: state, projection } = row;
  if (state === "succeeded") return "done";
  if (state === "failed" || state === "stopped") return state;
  if (waitsOnPerson) return "needs-you";
  if (projection?.liveness?.verdict === "live" || projection?.outcome === "in_progress") {
    return "building";
  }
  if (state === "ready" || state === "queued" || state === "pending") return "queued";
  return "unknown";
};

const workerRow = (
  row: RawWorker,
  worktrees: ReadonlyMap<unknown, Row>,
  projects: ReadonlyArray<FactoryProject>,
  now: number,
) => {
  const { projection } = row;
  const listed = worktrees.get(projection?.workspace?.id ?? row.resource?.worktreeId);
  const path = projection?.workspace?.id ?? row.resource?.worktreeId;
  const place = placeOf(path, worktrees, projects);
  const providerId = projection?.provider?.id;
  const modelId = projection?.provider?.model;
  const crew = deriveJobCrew(providerId, modelId) ?? deriveJobCrew(row.agentId, modelId);
  const project =
    place.project ?? deriveJobProject(projection?.workspace?.id ?? listed?.worktree, projects);
  const seat = deriveJobSeat(row.title ?? row.displayName ?? listed?.displayName);
  const categories = projection?.attention?.categories;
  const attention = (Array.isArray(categories) ? categories : [])
    .filter((word) => !DESCRIPTIVE.includes(word))
    .slice(0, 4)
    .map((word) => scrub(word, 60));
  const stage = stageOf(row, attention.length > 0);
  const liveness = oneOf(["live", "exited", "unverifiable"], projection?.liveness?.verdict);
  // `liveness.observedAt` is when Orca looked, which is always now. This is when the worker last
  // did something, or when the model it waits on went quiet.
  const updatedAt = instant(
    projection?.stage?.modelWait?.since ?? projection?.evidence?.lastObservedAt ?? 0,
  );
  const runKey = deriveJobRunKey(row.runId);
  return {
    key: keyOf(row.dispatchId),
    state: scrub(row.workerState, 40),
    stage,
    liveness,
    flag: workerFlag(stage, liveness, projection?.liveness?.reason, updatedAt, now),
    attention,
    project,
    worktree: place.worktree,
    ...(place.branch === undefined ? {} : { branch: place.branch }),
    crew,
    model: orNull(scrub(modelId, 80)),
    ...(runKey === null ? {} : { runKey }),
    ...(seat === null ? {} : { seat }),
    ...(updatedAt === 0 ? {} : { updatedAt }),
  };
};

const runRow = (row: Row) => ({
  key: keyOf(row.id),
  objective: scrub(row.objective, 160),
  wave: waveOf(row.objective),
});

const CREW_STATES = [
  "live",
  "capped",
  "needs-sign-in",
  "needs-top-up",
  "not-installed",
  "off-team",
] as const;

const crewState = (status: unknown, detail: string): (typeof CREW_STATES)[number] | "error" => {
  if (status === "live") return "live";
  // The probe reports an empty balance as capped, and only a top-up ends that one.
  if (status === "capped") return /\b402\b|balance/i.test(detail) ? "needs-top-up" : "capped";
  if (status === "signin") return "needs-sign-in";
  if (status === "missing") return "not-installed";
  return "error";
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A reset or top-up time the probe text states. Nothing is guessed when the text has none. */
export const parseCrewResetAt = (detail: string, base: number): number | null => {
  const iso = /\b(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/.exec(detail);
  if (iso?.[1] !== undefined) {
    const at = Date.parse(iso[1]);
    if (Number.isFinite(at)) return at;
  }
  const relative = /\bin\s+(\d{1,4})\s*(minute|min|hour|hr|day)s?\b/i.exec(detail);
  if (relative?.[1] !== undefined && relative[2] !== undefined) {
    const unit = relative[2].toLowerCase();
    const size = unit.startsWith("min") ? MINUTE_MS : unit.startsWith("h") ? HOUR_MS : DAY_MS;
    return base + Number(relative[1]) * size;
  }
  const dated =
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i.exec(
      detail,
    );
  if (dated?.[1] !== undefined && dated[2] !== undefined) {
    const month = MONTHS.indexOf(dated[1].toLowerCase());
    const day = Number(dated[2]);
    if (month < 0 || day < 1 || day > 31) return null;
    const year = dated[3] === undefined ? new Date(base).getFullYear() : Number(dated[3]);
    let at = new Date(year, month, day).getTime();
    if (dated[3] === undefined && at < base - DAY_MS) at = new Date(year + 1, month, day).getTime();
    return Number.isFinite(at) ? at : null;
  }
  return null;
};

const resetOf = (state: string, detail: string, base: number) =>
  state === "capped" || state === "needs-top-up" ? parseCrewResetAt(detail, base) : null;

const crewUsage = (row: Row) => {
  const usage = scrub(row.usage, 180);
  const limits = scrub(row.limits, 180);
  return {
    ...(usage === "" ? {} : { usage }),
    ...(limits === "" ? {} : { limits }),
  };
};

export const crewRow = (row: Row, checkedAt: number) => {
  const detail = scrub(row.detail, 180);
  const state = crewState(row.status, detail);
  return {
    id: scrub(row.id, 40),
    name: scrub(row.crew, 60),
    state,
    detail,
    checkedAt,
    resetsAt: resetOf(state, detail, checkedAt),
    ...crewUsage(row),
  };
};

/** A crew from the last document, cleaned again: the store may hold what someone else put there. */
const keptCrewRow = (row: Row): ReturnType<typeof crewRow> => ({
  id: scrub(row.id, 40),
  name: scrub(row.name, 60),
  state: CREW_STATES.find((state) => state === row.state) ?? "error",
  detail: scrub(row.detail, 180),
  checkedAt: instant(row.checkedAt),
  resetsAt: instant(row.resetsAt) || null,
  ...crewUsage(row),
});

const localDay = (at: number) => {
  const date = new Date(at);
  const two = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

const projectRow = (
  project: FactoryProject,
  reading: Reading<ReadonlyArray<RawPullRequest>>,
  healthByProject: ReadonlyMap<string, ProjectHealth> | undefined,
  now: number,
) => {
  const owner = project.repo.split("/")[0]!.toLowerCase();
  const pullRequests = rowsOf(reading)
    .filter(({ number }) => Number.isSafeInteger(number) && number >= 0)
    .map((row) => {
      const gate = parseLatestGateComment(row.comments, owner);
      return {
        number: row.number,
        title: scrub(row.title, 120),
        state: row.state === "MERGED" ? "merged" : "open",
        draft: row.isDraft === true,
        branch: scrub(row.headRefName, 80),
        wave: waveOf(row.headRefName),
        createdAt: instant(row.createdAt),
        mergedAt: row.mergedAt === null ? null : instant(row.mergedAt),
        ci: ciFromStatusCheckRollup(row.statusCheckRollup),
        ...(gate === null
          ? {}
          : {
              builderFamily: gate.builder,
              reviewerFamily: gate.reviewer,
              sameFamily: gate.sameFamily,
              touchesSpine: gate.spine,
              gates: {
                verdict: gate.verdict,
                security: gate.security,
                design: gate.design,
                qa: gate.qa,
              },
            }),
        listed: row.state === "OPEN" || now - instant(row.mergedAt) < MERGED_FOR_MS,
      };
    })
    .filter(({ listed }) => listed)
    .map(({ listed: _, ...row }) => row)
    // Open ones first, then the newest, so a cut list loses the oldest merges.
    .toSorted((a, b) => (b.mergedAt ?? Infinity) - (a.mergedAt ?? Infinity) || b.number - a.number);
  const counts = new Map<string, number>();
  for (const { mergedAt } of pullRequests.toReversed()) {
    if (mergedAt !== null)
      counts.set(localDay(mergedAt), (counts.get(localDay(mergedAt)) ?? 0) + 1);
  }
  // Calendar dates use the workflow machine's local timezone: today plus 13 preceding local days.
  const today = new Date(now);
  today.setHours(12, 0, 0, 0);
  const days = Array.from({ length: 14 }, (_, index) => {
    const day = new Date(today);
    day.setDate(today.getDate() - (13 - index));
    const key = localDay(day.getTime());
    return { day: key, count: counts.get(key) ?? 0 };
  });
  const projectHealth = healthByProject?.get(project.key);
  return {
    key: project.key,
    name: project.name,
    repo: project.repo,
    source: health(reading, now),
    pullRequests,
    mergesByDay: days,
    ...(projectHealth?.knownFindings !== undefined
      ? { knownFindings: projectHealth.knownFindings }
      : {}),
    ...(projectHealth ? { files: projectHealth.files } : {}),
  };
};

interface Crews {
  readonly source: SourceHealth;
  readonly from: "probe" | "document";
  readonly rows: ReadonlyArray<Row>;
}

export interface StatusInput {
  readonly now: number;
  readonly mac: string;
  readonly projects: Reading<ReadonlyArray<FactoryProject>>;
  readonly agents: Reading<ReadonlyArray<Row>>;
  readonly workers: Reading<ReadonlyArray<RawWorker>>;
  readonly workerOmitted?: number;
  readonly workerErrorCategory?: ErrorCategory;
  /** Only names and branches come from here, so a failure shows in no source. */
  readonly worktrees: Reading<ReadonlyArray<Row>>;
  readonly runs: Reading<ReadonlyArray<Row>>;
  readonly crews: Crews;
  readonly pullRequests: ReadonlyMap<string, Reading<ReadonlyArray<RawPullRequest>>>;
  readonly macs?: ReadonlyArray<ParitySnapshot>;
  readonly projectHealth?: ReadonlyMap<string, ProjectHealth>;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const workerRetention = (stage: string) => {
  if (stage === "done" || stage === "stopped") return 2;
  return stage === "failed" ? 1 : 0;
};

const assemble = (input: StatusInput) => {
  const { now } = input;
  const known = rowsOf(input.projects);
  const worktrees = new Map(rowsOf(input.worktrees).map((row) => [row.id, row]));
  const projects = known.map((project) =>
    projectRow(
      project,
      input.pullRequests.get(project.key) ?? failed("failed"),
      input.projectHealth,
      now,
    ),
  );
  // The most useful rows lead each list, because `fit` cuts from the end.
  const agents = rowsOf(input.agents)
    .map((row) => agentRow(row, known))
    .toSorted(
      (a, b) =>
        Number(a.state === "done") - Number(b.state === "done") || b.updatedAt - a.updatedAt,
    );
  const workers = rowsOf(input.workers)
    .map((row) => workerRow(row, worktrees, known, now))
    .toSorted((a, b) => workerRetention(a.stage) - workerRetention(b.stage));
  const unread = projects.find((project) => !project.source.ok);
  const openPullRequests = projects.flatMap((project) =>
    project.pullRequests
      .filter((pullRequest) => pullRequest.state === "open" && !pullRequest.draft)
      .map((pullRequest) => ({
        project: project.key,
        number: pullRequest.number,
        createdAt: pullRequest.createdAt,
        ci: pullRequest.ci,
        ...(pullRequest.gates === undefined
          ? {}
          : {
              gates: {
                ...pullRequest.gates,
                ...(pullRequest.touchesSpine === undefined
                  ? {}
                  : { spine: pullRequest.touchesSpine }),
                ...(pullRequest.sameFamily === undefined
                  ? {}
                  : { sameFamily: pullRequest.sameFamily }),
              },
            }),
      })),
  );
  return {
    schemaVersion: 1,
    mac: { label: input.mac },
    capturedAt: now,
    sources: {
      agents: health(input.agents, now),
      workers:
        input.workerErrorCategory === undefined
          ? health(input.workers, now)
          : health(failed(input.workerErrorCategory), now),
      runs: health(input.runs, now),
      crews: input.crews.source,
      pullRequests: input.projects.ok
        ? (unread?.source ?? { ok: true, at: now, errorCategory: null })
        : health(input.projects, now),
    },
    omitted: {
      agents: 0,
      workers: input.workerOmitted ?? 0,
      runs: 0,
      pullRequests: 0,
      macs: Math.max(0, (input.macs?.length ?? 0) - MAX_MACS),
    },
    agents,
    workers,
    seats: deriveSeats(agents, workers),
    runs: rowsOf(input.runs).map(runRow),
    crews: input.crews.rows
      .slice(0, 20)
      .map((row) =>
        input.crews.from === "probe" ? crewRow(row, input.crews.source.at) : keptCrewRow(row),
      ),
    projects,
    mergeQueue: deriveMergeQueue(openPullRequests),
    ...(input.macs === undefined ? {} : { macs: input.macs.slice(0, MAX_MACS) }),
  };
};

/** Cuts the largest list from its end until the document fits, counting what went. */
const fit = (status: ReturnType<typeof assemble>) => {
  const lists = [
    { name: "agents" as const, rows: status.agents as Array<unknown> },
    { name: "workers" as const, rows: status.workers as Array<unknown> },
    { name: "runs" as const, rows: status.runs as Array<unknown> },
    ...(status.macs === undefined
      ? []
      : [{ name: "macs" as const, rows: status.macs as Array<unknown> }]),
    ...status.projects.map((project) => ({
      name: "pullRequests" as const,
      rows: project.pullRequests as Array<unknown>,
    })),
    ...(status.mergeQueue === undefined
      ? []
      : [{ name: "mergeQueue" as const, rows: status.mergeQueue.entries as Array<unknown> }]),
  ];
  while (bytes(status) > MAX_STATUS_BYTES) {
    const largest = lists.toSorted((a, b) => bytes(b.rows) - bytes(a.rows))[0];
    if (largest === undefined || largest.rows.length === 0) break;
    const removed = largest.rows.splice(Math.floor(largest.rows.length * 0.9));
    if (largest.name === "mergeQueue") {
      status.mergeQueue!.omitted = (status.mergeQueue!.omitted ?? 0) + removed.length;
    } else if (largest.name === "pullRequests") {
      const queue = status.mergeQueue;
      if (queue !== undefined) {
        const kept = queue.entries.filter((entry) =>
          status.projects.some(
            (project) =>
              entry.project === project.key &&
              project.pullRequests.some((pullRequest) => entry.number === pullRequest.number),
          ),
        );
        const dropped = queue.entries.length - kept.length;
        if (dropped > 0) {
          queue.entries.splice(0, queue.entries.length, ...kept);
          queue.omitted = (queue.omitted ?? 0) + dropped;
        }
      }
      status.omitted[largest.name] += removed.length;
    } else {
      status.omitted[largest.name] += removed.length;
    }
  }
  return status;
};

export type Status = ReturnType<typeof assemble>;
export const buildStatus = (input: StatusInput): Status => fit(assemble(input));

// Reading the sources

/** What to run. Each is one fixed program, so no source can name another. */
export type Program = "orca" | "gh" | "probe" | "git";
type Output = { readonly ok: true; readonly stdout: string } | Failed;
export type Run = (program: Program, args: ReadonlyArray<string>) => Promise<Output>;

const PROGRAMS: Readonly<
  Record<
    Program,
    { readonly timeout: number; readonly paths: (home: string) => ReadonlyArray<string> }
  >
> = {
  orca: {
    timeout: 20_000,
    paths: () => ["/usr/local/bin/orca", "/Applications/Orca.app/Contents/Resources/bin/orca"],
  },
  gh: { timeout: 20_000, paths: () => ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] },
  git: { timeout: 20_000, paths: () => ["/usr/bin/git"] },
  probe: {
    // The probe gives each crew 50 seconds and asks them side by side.
    timeout: 75_000,
    paths: (home) => [NodePath.join(home, "Code/infinitearch-agent-kit/bin/factory-probe")],
  },
};

const firstExecutable = async (paths: ReadonlyArray<string>) => {
  for (const path of paths) {
    const found = await NodeFSP.access(path, NodeFSP.constants.X_OK).then(
      () => true,
      () => false,
    );
    if (found) return path;
  }
  return undefined;
};

/** Runs a program without a shell. What it printed on failure may hold a key, so it is dropped. */
export const runIn =
  (home: string, user: string, signal?: AbortSignal): Run =>
  async (program, args) => {
    const { timeout, paths } = PROGRAMS[program];
    const file = await firstExecutable(paths(home));
    if (file === undefined) return failed("not-installed");
    return new Promise((resolve) => {
      NodeChildProcess.execFile(
        file,
        args,
        {
          cwd: home,
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: 8 * 1024 * 1024,
          ...(signal === undefined ? {} : { signal }),
          // The server's own environment holds provider keys that none of these need.
          env: {
            HOME: home,
            USER: user,
            LOGNAME: user,
            LANG: "en_US.UTF-8",
            PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            NO_COLOR: "1",
            GH_PROMPT_DISABLED: "1",
            GH_NO_UPDATE_NOTIFIER: "1",
          },
        },
        (error, stdout) => {
          if (error === null) return resolve({ ok: true, stdout });
          if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            return resolve(failed("too-large"));
          }
          if (error.killed === true) return resolve(failed("timeout"));
          // `gh` exits 4 when it needs a sign-in.
          resolve(failed(program === "gh" && error.code === 4 ? "needs-sign-in" : "failed"));
        },
      );
    });
  };

/** The rows `pick` finds in a program's JSON. Never rejects. */
const readRows = async <A = Row>(
  run: Run,
  program: Program,
  args: ReadonlyArray<string>,
  pick: (output: any) => unknown,
): Promise<Reading<ReadonlyArray<A>>> => {
  try {
    const output = await run(program, args);
    if (!output.ok) return output;
    const rows = await Promise.resolve(output.stdout)
      .then((stdout) => pick(JSON.parse(stdout)))
      .catch(() => undefined);
    if (!Array.isArray(rows)) return failed("bad-output");
    return {
      ok: true,
      value: rows.filter(isRow) as Array<A>,
    };
  } catch {
    return failed("failed");
  }
};

const OPEN_PULL_REQUEST_FIELDS =
  "number,title,state,isDraft,createdAt,mergedAt,headRefName,comments,statusCheckRollup";
const MERGED_PULL_REQUEST_FIELDS = "number,title,state,isDraft,createdAt,mergedAt,headRefName";

export const readPullRequests = async (
  run: Run,
  { repo }: FactoryProject,
  now: number,
): Promise<Reading<ReadonlyArray<RawPullRequest>>> => {
  const since = new Date(now - MERGED_FOR_MS).toISOString().slice(0, 10);
  const list = (fields: string, args: ReadonlyArray<string>) =>
    readRows<RawPullRequest>(
      run,
      "gh",
      ["pr", "list", "--repo", repo, "--json", fields, ...args],
      (output) => output,
    );
  const [open, merged] = await Promise.all([
    list(OPEN_PULL_REQUEST_FIELDS, ["--state", "open", "--limit", "100"]),
    list(MERGED_PULL_REQUEST_FIELDS, [
      "--state",
      "merged",
      "--limit",
      "500",
      "--search",
      `merged:>=${since}`,
    ]),
  ]);
  if (!open.ok) return open;
  if (!merged.ok) return merged;
  return { ok: true, value: [...open.value, ...merged.value] };
};

const readConfig = (home: string): Promise<Reading<FactoryConfig>> =>
  NodeFSP.readFile(NodePath.join(factoryFolder(home), "projects.json"), "utf8").then(
    parseFactoryConfig,
    (error: NodeJS.ErrnoException) =>
      failed(error.code === "ENOENT" ? "not-configured" : "bad-config"),
  );

const factoryFolder = (home: string) => NodePath.join(home, ".infinitearch", "factory");

const keptHealth = (value: unknown): SourceHealth | undefined => {
  if (!isRow(value) || typeof value.ok !== "boolean") return undefined;
  const at = instant(value.at);
  const errorCategory = ERROR_CATEGORIES.find((known) => known === value.errorCategory) ?? null;
  return at === 0 ? undefined : { ok: value.ok, at, errorCategory };
};

/**
 * The crews of the last document, for the ticks between probes. It must never throw: the document
 * would then not be replaced, and every later tick would fail on the same one.
 */
const lastCrews = (previous: unknown, now: number): Crews => {
  const status = isRow(previous) && previous.schemaVersion === 1 ? previous : {};
  const source = keptHealth(isRow(status.sources) ? status.sources.crews : undefined);
  const rows = (Array.isArray(status.crews) ? status.crews : []).filter(
    (row) => isRow(row) && typeof row.id === "string" && typeof row.name === "string",
  );
  return { source: source ?? health(failed("failed"), now), from: "document", rows };
};

/** Reads every source. One that fails says so in the document and never rejects. */
export const collectStatus = async (options: {
  readonly home: string;
  readonly now: number;
  /** The last document, whatever the store held. */
  readonly previous: unknown;
  readonly probeDue: boolean;
  readonly run: Run;
  readonly installReader?: InstallReader;
}): Promise<Status> => {
  const { home, now, previous, probeDue, run } = options;
  const config = await readConfig(home);
  const projects = config.ok ? config.value.projects : [];
  const readCrews = async (): Promise<Crews> => {
    const last = lastCrews(previous, now);
    if (!probeDue) return last;
    const probed = await readRows(run, "probe", [], (output) => output);
    // After a failed probe the last answers stay, each with the time it was given.
    const source = health(probed, now);
    return probed.ok ? { source, from: "probe", rows: probed.value } : { ...last, source };
  };
  const readAllPullRequests = async () => {
    const readings = new Map<string, Reading<ReadonlyArray<RawPullRequest>>>();
    for (let from = 0; from < projects.length; from += 4) {
      await Promise.all(
        projects.slice(from, from + 4).map(async (project) => {
          readings.set(project.key, await readPullRequests(run, project, now));
        }),
      );
    }
    return readings;
  };
  const mac = config.ok ? config.value.mac : "This Mac";
  const [agents, workers, worktrees, runs, crews, pullRequests] = await Promise.all([
    readRows(run, "orca", ["agent", "list", "--json"], (output) => output.result.agents),
    readWorkerList((args) => run("orca", args)),
    readRows(run, "orca", ["worktree", "list", "--json"], (output) => output.result.worktrees),
    readRows(run, "orca", ["orchestration", "run-list", "--json"], (output) => output.result.runs),
    readCrews(),
    readAllPullRequests(),
  ]);
  const parity = await collectParity({
    label: mac,
    now,
    home,
    runGit: (args) => run("git", args),
    runOrca: (args) => run("orca", args),
    installReader: options.installReader ?? readInstall,
    crews: {
      ok: crews.source.ok,
      errorCategory: crews.source.errorCategory,
      rows: crews.rows,
    },
  });
  const projectHealthEntries = await Promise.all(
    projects.map(async (project) => [project.key, await readProjectHealth(home, project)] as const),
  );
  const base = buildStatus({
    now,
    mac,
    projects: config.ok ? { ok: true, value: projects } : config,
    agents,
    workers: { ok: true, value: workers.rows },
    workerOmitted: workers.omitted,
    ...(workers.errorCategory === undefined ? {} : { workerErrorCategory: workers.errorCategory }),
    worktrees,
    runs,
    crews,
    pullRequests,
    macs: [parity],
    projectHealth: new Map(projectHealthEntries),
  });
  // Last, and counted against the same limit, so the Macs can never push the document past it.
  const otherMacs = await collectOtherMacs({
    run,
    home,
    fallbackSelf: mac,
    now,
    previous,
    baseBytes: bytes(base),
  });
  return { ...base, ...otherMacs };
};
