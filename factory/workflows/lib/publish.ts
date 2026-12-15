// Plain Node code with no T3 or Effect import, like `factory-status.ts` beside it.
// oxlint-disable effecttsgo/node-builtin-import -- a workflow file runs outside the repo, with Node alone.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { type ErrorCategory, MAX_STATUS_BYTES, type Run, scrub } from "./factory-status.ts";

/** A private repo. Each Mac writes only its own `<label>.json` on one branch. */
export const STATUS_REPO = "Rla102277/ArchambaultAi";
export const STATUS_BRANCH = "factory-status";
export const PUBLISH_EVERY_MS = 5 * 60_000;
/** The store value is read as it stands, so a runaway one is refused before it is walked. */
const MAX_STORED_BYTES = 256 * 1024;
const MAX_TEXT = 120;
const MAX_PULL_REQUESTS = 30;

export const MAC_LABEL = /^[a-z0-9-]{1,24}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH_NAME = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,99}$/;

export type Row = Readonly<Record<string, unknown>>;
export const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const rowsOf = (value: unknown): ReadonlyArray<Row> =>
  Array.isArray(value) ? value.filter(isRow) : [];
const count = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
const text = (value: unknown) => scrub(value, MAX_TEXT);
const textOrNull = (value: unknown) => text(value) || null;
const only = <const A extends string>(allowed: ReadonlyArray<A>, value: unknown) =>
  allowed.find((word) => word === value) ?? null;

// What another Mac needs

const ERROR_WORDS = [
  "not-installed",
  "not-configured",
  "bad-config",
  "needs-sign-in",
  "timeout",
  "too-large",
  "bad-output",
  "failed",
] as const;
const CREW_STATES = [
  "live",
  "capped",
  "needs-sign-in",
  "needs-top-up",
  "not-installed",
  "off-team",
  "error",
] as const;
const NEED_KINDS = ["blind-pick", "decision", "sign-in", "top-up", "blocked"] as const;
const AGENT_STATES = ["working", "blocked", "waiting", "done"] as const;
const WORKER_STAGES = [
  "queued",
  "building",
  "in-review",
  "needs-you",
  "merged",
  "done",
  "failed",
  "stopped",
] as const;
const SOURCES = ["agents", "workers", "runs", "crews", "pullRequests"] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Lists are cut here, so a file cannot grow past what a page could show. */
const MAX_CREWS = 12;
const MAX_PROJECTS = 12;
const MAX_DAYS = 31;
const MAX_ENTRIES = 50;

const tally = <A extends string>(
  rows: ReadonlyArray<Row>,
  field: string,
  words: ReadonlyArray<A>,
) =>
  Object.fromEntries(
    [...words, "unknown"].map((word) => [
      word,
      rows.filter(
        (row) => (words.some((known) => known === row[field]) ? row[field] : "unknown") === word,
      ).length,
    ]),
  );

const health = (value: unknown) => {
  const source = isRow(value) ? value : {};
  return {
    ok: source.ok === true,
    at: count(source.at),
    errorCategory: only(ERROR_WORDS, source.errorCategory),
  };
};
const orNull = (value: unknown) => (value === null || value === undefined ? null : count(value));
const list = (value: unknown, max: number) => rowsOf(value).slice(0, max);

/**
 * Rebuilds a snapshot from `input` and nothing else: known keys only, fixed words, counts, cut
 * lists and scrubbed short strings. It is the one gate both sides use: before a file leaves this
 * Mac, and for a file that came from another Mac, which is untrusted. It reads at fixed depths,
 * so nesting in `input` costs nothing. `undefined` when the identity or time is missing.
 */
export const sanitizeSnapshot = (input: unknown) => {
  if (!isRow(input) || input.schemaVersion !== 1 || !isRow(input.mac)) return undefined;
  const label = input.mac.label;
  if (typeof label !== "string" || !MAC_LABEL.test(label)) return undefined;
  const capturedAt = count(input.capturedAt);
  const snapshotAt = count(input.mac.snapshotAt);
  if (capturedAt === 0 || snapshotAt === 0) return undefined;
  const sources = isRow(input.sources) ? input.sources : {};
  const counts = isRow(input.counts) ? input.counts : {};
  const countsOf = (value: unknown, words: ReadonlyArray<string>) => {
    const found = isRow(value) ? value : {};
    return Object.fromEntries([...words, "unknown"].map((word) => [word, count(found[word])]));
  };
  return {
    schemaVersion: 1 as const,
    mac: {
      label,
      snapshotAt,
      kitCommit: textOrNull(input.mac.kitCommit),
      installDone: input.mac.installDone === true,
      crewsSignedIn: (Array.isArray(input.mac.crewsSignedIn) ? input.mac.crewsSignedIn : [])
        .slice(0, MAX_CREWS)
        .map(text)
        .filter((id) => id !== ""),
      orcaVersion: textOrNull(input.mac.orcaVersion),
    },
    capturedAt,
    sources: Object.fromEntries(SOURCES.map((name) => [name, health(sources[name])])),
    counts: {
      agents: countsOf(counts.agents, AGENT_STATES),
      workers: countsOf(counts.workers, WORKER_STAGES),
      flagged: count(counts.flagged),
      runs: count(counts.runs),
    },
    crews: list(input.crews, MAX_CREWS).flatMap((crew) => {
      const state = only(CREW_STATES, crew.state);
      return state === null
        ? []
        : [
            {
              id: text(crew.id),
              name: text(crew.name),
              state,
              checkedAt: count(crew.checkedAt),
              resetsAt: orNull(crew.resetsAt),
            },
          ];
    }),
    projects: list(input.projects, MAX_PROJECTS).map((project) => ({
      key: text(project.key),
      name: text(project.name),
      source: health(project.source),
      ...(typeof project.knownFindings === "number"
        ? { knownFindings: count(project.knownFindings) }
        : {}),
      ...(isRow(project.files) &&
      isRow(project.files.guide) &&
      isRow(project.files.board) &&
      isRow(project.files.spec)
        ? {
            files: {
              guide: {
                name: "CLAUDE.md",
                exists: project.files.guide.exists === true,
              },
              board: {
                name: "BOARD.md",
                exists: project.files.board.exists === true,
              },
              spec: {
                name: "SPEC.md",
                exists: project.files.spec.exists === true,
              },
            },
          }
        : {}),
      pullRequests: list(project.pullRequests, MAX_PULL_REQUESTS).map((pull) => ({
        number: count(pull.number),
        state: only(["open", "merged"], pull.state),
        draft: pull.draft === true,
        wave: orNull(pull.wave),
        createdAt: count(pull.createdAt),
        mergedAt: orNull(pull.mergedAt),
        ci: only(["passing", "failing", "pending", "none"], pull.ci),
        localCheck: only(["pass", "fail", "pending"], pull.localCheck),
        gates: isRow(pull.gates)
          ? {
              verdict: only(["pass", "fail", "pending"], pull.gates.verdict),
              security: only(["pass", "block", "pending"], pull.gates.security),
              design: only(["pass", "fail", "pending", "not-needed"], pull.gates.design),
              qa: only(["pass", "fail", "pending"], pull.gates.qa),
            }
          : null,
      })),
      mergesByDay: list(project.mergesByDay, MAX_DAYS).flatMap((day) =>
        typeof day.day === "string" && DAY.test(day.day)
          ? [{ day: day.day, count: count(day.count) }]
          : [],
      ),
    })),
    mergeQueue: isRow(input.mergeQueue)
      ? {
          state: only(["moving", "stopped"], input.mergeQueue.state),
          entries: list(input.mergeQueue.entries, MAX_ENTRIES).map((entry) => ({
            project: text(entry.project),
            number: count(entry.number),
          })),
        }
      : null,
    needsYou: list(input.needsYou, MAX_ENTRIES).flatMap((item) => {
      const kind = only(NEED_KINDS, item.kind);
      return kind === null
        ? []
        : [
            {
              kind,
              title: text(item.title),
              project: textOrNull(item.project),
              since: count(item.since),
            },
          ];
    }),
  };
};
export type Snapshot = NonNullable<ReturnType<typeof sanitizeSnapshot>>;

/**
 * The part of a status document that another Mac shows read-only: counts, states, crews, pull
 * request numbers and gates, ages and the titles of what needs the owner. Messages, worker rows,
 * agent titles, branches, links and choices stay home. `undefined` when `doc` is no status.
 */
export const toSnapshot = (doc: unknown, label: string): Snapshot | undefined => {
  if (!isRow(doc) || doc.schemaVersion !== 1) return undefined;
  const crews = rowsOf(doc.crews);
  const workers = rowsOf(doc.workers);
  const own = rowsOf(doc.macs).find((mac) => mac.label === label) ?? {};
  return sanitizeSnapshot({
    schemaVersion: 1,
    mac: {
      label,
      snapshotAt: doc.capturedAt,
      kitCommit: own.kitCommit,
      installDone: own.installDone,
      orcaVersion: own.orcaVersion,
      crewsSignedIn: crews.filter((crew) => crew.state === "live").map((crew) => crew.id),
    },
    capturedAt: doc.capturedAt,
    sources: doc.sources,
    counts: {
      agents: tally(rowsOf(doc.agents), "state", AGENT_STATES),
      workers: tally(workers, "stage", WORKER_STAGES),
      flagged: workers.filter((worker) => worker.flag !== null && worker.flag !== undefined).length,
      runs: rowsOf(doc.runs).length,
    },
    crews,
    projects: doc.projects,
    mergeQueue: doc.mergeQueue,
    needsYou: doc.needsYou,
  });
};

// The label

/** `mac.json` (`{"label": …}`) or the `mac` of `projects.json`, in the factory folder. */
export const readMacLabel = async (home: string): Promise<string | undefined> => {
  const folder = NodePath.join(home, ".infinitearch", "factory");
  const labelIn = async (file: string, key: string) => {
    try {
      const parsed: unknown = JSON.parse(
        await NodeFSP.readFile(NodePath.join(folder, file), "utf8"),
      );
      const found = isRow(parsed) ? parsed[key] : undefined;
      return typeof found === "string" && MAC_LABEL.test(found) ? found : undefined;
    } catch {
      return undefined;
    }
  };
  return (await labelIn("mac.json", "label")) ?? (await labelIn("projects.json", "mac"));
};

// Publishing

export type PublishResult =
  | { readonly published: true; readonly created: boolean; readonly capturedAt: number }
  | {
      readonly published: false;
      readonly reason: "synthetic" | "not-newer" | "invalid" | "unsafe-folder" | ErrorCategory;
    };

const gh = async (run: Run, args: ReadonlyArray<string>) => {
  try {
    return await run("gh", ["api", ...args]);
  } catch {
    return { ok: false, errorCategory: "failed" } as const;
  }
};
const json = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
};

/** Makes the status branch from the default branch when it is not there. */
const ensureBranch = async (run: Run): Promise<ErrorCategory | null> => {
  const refs = await gh(run, [`repos/${STATUS_REPO}/git/matching-refs/heads/${STATUS_BRANCH}`]);
  if (!refs.ok) return refs.errorCategory;
  const listed = json(refs.stdout);
  if (!Array.isArray(listed)) return "bad-output";
  if (rowsOf(listed).some((ref) => ref.ref === `refs/heads/${STATUS_BRANCH}`)) return null;
  const base = await gh(run, [`repos/${STATUS_REPO}`, "--jq", ".default_branch"]);
  if (!base.ok) return base.errorCategory;
  const name = base.stdout.trim();
  if (!BRANCH_NAME.test(name)) return "bad-output";
  const tip = await gh(run, [`repos/${STATUS_REPO}/git/ref/heads/${name}`, "--jq", ".object.sha"]);
  if (!tip.ok) return tip.errorCategory;
  const sha = tip.stdout.trim();
  if (!SHA.test(sha)) return "bad-output";
  const made = await gh(run, [
    "--method",
    "POST",
    `repos/${STATUS_REPO}/git/refs`,
    "--silent",
    "-f",
    `ref=refs/heads/${STATUS_BRANCH}`,
    "-f",
    `sha=${sha}`,
  ]);
  return made.ok ? null : made.errorCategory;
};

/** The files at the top of the status branch, by name. A listing never answers 404. */
export const listStatusFiles = async (
  run: Run,
): Promise<
  | { readonly ok: true; readonly files: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly errorCategory: ErrorCategory }
> => {
  const listing = await gh(run, [`repos/${STATUS_REPO}/contents?ref=${STATUS_BRANCH}`]);
  if (!listing.ok) return listing;
  const entries = json(listing.stdout);
  if (!Array.isArray(entries)) return { ok: false, errorCategory: "bad-output" };
  const files = new Map<string, string>();
  for (const entry of rowsOf(entries)) {
    if (typeof entry.name === "string" && typeof entry.sha === "string" && SHA.test(entry.sha)) {
      files.set(entry.name, entry.sha);
    }
  }
  return { ok: true, files };
};

/** A clock this far ahead is wrong, and its documents would block every honest one after. */
const FUTURE_SLACK_MS = 5 * 60_000;

/**
 * The checked body to upload, or why not. The time it returns is the one in the document that was
 * checked, which is what the caller records as published.
 */
export const prepareSnapshot = (options: {
  readonly stored: unknown;
  readonly label: string;
  readonly lastPublishedAt: number;
  readonly now: number;
}):
  | { readonly ok: true; readonly capturedAt: number; readonly body: string }
  | {
      readonly ok: false;
      readonly reason: Exclude<PublishResult, { published: true }>["reason"];
    } => {
  const { label, lastPublishedAt, now } = options;
  const skip = (reason: Exclude<PublishResult, { published: true }>["reason"]) =>
    ({ ok: false, reason }) as const;
  try {
    let doc = options.stored;
    if (typeof doc === "string") {
      if (Buffer.byteLength(doc) > MAX_STORED_BYTES) return skip("too-large");
      doc = json(doc);
    } else if (Buffer.byteLength(JSON.stringify(doc) ?? "") > MAX_STORED_BYTES) {
      return skip("too-large");
    }
    if (!isRow(doc) || doc.schemaVersion !== 1) return skip("invalid");
    if (doc.synthetic === true) return skip("synthetic");
    const snapshot = toSnapshot(doc, label);
    if (snapshot === undefined) return skip("invalid");
    if (snapshot.capturedAt > now + FUTURE_SLACK_MS) return skip("invalid");
    if (snapshot.capturedAt <= lastPublishedAt) return skip("not-newer");
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body) > MAX_STATUS_BYTES) return skip("too-large");
    return { ok: true, capturedAt: snapshot.capturedAt, body };
  } catch {
    return skip("failed");
  }
};

/** Makes `folder` and leaves it ours alone: owned by this user, with no group or other access. */
const privateFolder = async (folder: string) => {
  try {
    await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
    const before = await NodeFSP.stat(folder);
    if (!before.isDirectory() || before.uid !== process.getuid?.()) return false;
    // `mkdir` leaves the mode of a folder that was already there.
    await NodeFSP.chmod(folder, 0o700);
    return ((await NodeFSP.stat(folder)).mode & 0o077) === 0;
  } catch {
    return false;
  }
};

/**
 * Writes `body` as `<label>.json`. The request goes in a private file, not in the arguments: the
 * arguments of a running program are readable by every account on the Mac. Never rejects, and the
 * result holds a category at most: what `gh` printed, its sign-in state and its token stay out.
 */
export const uploadSnapshot = async (options: {
  readonly run: Run;
  readonly label: string;
  readonly body: string;
  readonly capturedAt: number;
  /** A folder only this account can read, such as `~/.infinitearch/factory`. */
  readonly folder: string;
}): Promise<PublishResult> => {
  const { run, label, body, capturedAt, folder } = options;
  let draft: string | undefined;
  try {
    if (!(await privateFolder(folder))) return { published: false, reason: "unsafe-folder" };
    const branch = await ensureBranch(run);
    if (branch !== null) return { published: false, reason: branch };
    const listing = await listStatusFiles(run);
    if (!listing.ok) return { published: false, reason: listing.errorCategory };
    const file = `${label}.json`;
    const sha = listing.files.get(file);
    draft = NodePath.join(folder, `.publish.${NodeCrypto.randomUUID()}.tmp`);
    await NodeFSP.writeFile(
      draft,
      JSON.stringify({
        message: `factory status ${label}`,
        branch: STATUS_BRANCH,
        content: Buffer.from(body).toString("base64"),
        ...(sha === undefined ? {} : { sha }),
      }),
      { flag: "wx", mode: 0o600 },
    );
    const put = await gh(run, [
      "--method",
      "PUT",
      `repos/${STATUS_REPO}/contents/${file}`,
      "--silent",
      "--input",
      draft,
    ]);
    return put.ok
      ? { published: true, created: sha === undefined, capturedAt }
      : { published: false, reason: put.errorCategory };
  } catch {
    return { published: false, reason: "failed" };
  } finally {
    if (draft !== undefined) await NodeFSP.rm(draft, { force: true }).catch(() => undefined);
  }
};

/** Prepares and uploads in one go. The workflow does the two apart, to record the time between. */
export const publishSnapshot = async (options: {
  readonly run: Run;
  readonly label: string;
  readonly stored: unknown;
  readonly lastPublishedAt: number;
  readonly now: number;
  readonly folder: string;
}): Promise<PublishResult> => {
  const prepared = prepareSnapshot(options);
  if (!prepared.ok) return { published: false, reason: prepared.reason };
  return uploadSnapshot({ ...options, ...prepared });
};
