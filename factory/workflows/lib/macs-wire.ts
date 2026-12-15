// Plain Node code, like `factory-status.ts` beside it. Reads what the other Macs published and
// hands it to the status document. Read only: nothing is sent.
// oxlint-disable effecttsgo/node-builtin-import -- a workflow file runs outside the repo, with Node alone.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { MAX_STATUS_BYTES, type ErrorCategory, type Run, scrub } from "./factory-status.ts";
import { readOtherMacs } from "./other-macs.ts";
import { MAC_LABEL, readMacLabel } from "./publish.ts";

export const OTHER_MACS_EVERY_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MAX_KNOWN = 4;
/** The other Macs share this much of the document, and no more than what is left of it. */
const OTHER_MACS_MAX_BYTES = 4 * 1024;
const MAX_CREWS = 8;
const MAX_FAILURES = 10;

export interface OtherMacEntry {
  readonly label: string;
  readonly snapshotAt: number | null;
  readonly ageMs: number | null;
  readonly kitCommit: string | null;
  readonly installDone: boolean | null;
  readonly crewsSignedIn: ReadonlyArray<string> | null;
  readonly orcaVersion: string | null;
}

export interface OtherMacsDocument {
  readonly otherMacs: ReadonlyArray<OtherMacEntry>;
  readonly otherMacsSource: {
    readonly ok: boolean;
    readonly at: number;
    readonly errorCategory: ErrorCategory | null;
  };
  readonly otherMacsOmitted: number;
  readonly otherMacsUnlisted: number;
  readonly otherMacsFailures: number;
}

type Row = Readonly<Record<string, unknown>>;
const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
const orNull = (text: string) => (text === "" ? null : text);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** One entry rebuilt from known keys with scrubbed text, whether it was read now or kept. */
export const cleanEntry = (value: unknown): OtherMacEntry | undefined => {
  if (!isRow(value) || typeof value.label !== "string" || !MAC_LABEL.test(value.label)) {
    return undefined;
  }
  const crews = Array.isArray(value.crewsSignedIn)
    ? value.crewsSignedIn
        .slice(0, MAX_CREWS)
        .map((crew) => scrub(crew, 40))
        .filter((crew) => crew !== "")
    : null;
  return {
    label: value.label,
    snapshotAt: value.snapshotAt === null ? null : count(value.snapshotAt) || null,
    ageMs: value.ageMs === null || value.ageMs === undefined ? null : count(value.ageMs),
    kitCommit: orNull(scrub(value.kitCommit, 40)),
    installDone: typeof value.installDone === "boolean" ? value.installDone : null,
    crewsSignedIn: crews,
    orcaVersion: orNull(scrub(value.orcaVersion, 40)),
  };
};

/** Cuts from the end until the Macs fit their own share and what is left of the document. */
export const fitOtherMacs = (
  entries: ReadonlyArray<OtherMacEntry>,
  baseBytes: number,
): { readonly kept: ReadonlyArray<OtherMacEntry>; readonly omitted: number } => {
  const room = Math.min(OTHER_MACS_MAX_BYTES, MAX_STATUS_BYTES - baseBytes - 1024);
  const kept = [...entries];
  while (kept.length > 0 && bytes(kept) > room) kept.pop();
  return { kept, omitted: entries.length - kept.length };
};

/** The Macs this Mac lists as its own: `macs` in `mac.json`, else in `projects.json`. */
export const readKnownMacs = async (home: string, self: string): Promise<ReadonlyArray<string>> => {
  const folder = NodePath.join(home, ".infinitearch", "factory");
  for (const file of ["mac.json", "projects.json"]) {
    try {
      const parsed: unknown = JSON.parse(
        await NodeFSP.readFile(NodePath.join(folder, file), "utf8"),
      );
      const listed = isRow(parsed) ? parsed.macs : undefined;
      if (!Array.isArray(listed)) continue;
      return [
        ...new Set(
          listed.filter(
            (label): label is string =>
              typeof label === "string" && MAC_LABEL.test(label) && label !== self,
          ),
        ),
      ].slice(0, MAX_KNOWN);
    } catch {
      continue;
    }
  }
  return [];
};

const lastDocument = (previous: unknown) => {
  if (!isRow(previous) || previous.schemaVersion !== 1) return undefined;
  const source = previous.otherMacsSource;
  if (!isRow(source) || !Number.isSafeInteger(source.at)) return undefined;
  return {
    at: Number(source.at),
    failures: Math.min(MAX_FAILURES, count(previous.otherMacsFailures)),
    macs: (Array.isArray(previous.otherMacs) ? previous.otherMacs : [])
      .slice(0, MAX_KNOWN)
      .map(cleanEntry)
      .filter((entry) => entry !== undefined),
    unlisted: count(previous.otherMacsUnlisted),
  };
};

/** Five minutes, doubled for each read in a row that failed, up to thirty. */
export const waitAfter = (failures: number) =>
  Math.min(MAX_BACKOFF_MS, OTHER_MACS_EVERY_MS * 2 ** failures);

/**
 * The other Macs for the status document. Never throws. Before the wait is over the last answer
 * stays, cleaned again. A failed read keeps the last Macs and says so in the source, so the page
 * shows them as old rather than as gone. `baseBytes` is the size of the rest of the document.
 */
export const collectOtherMacs = async (options: {
  readonly run: Run;
  readonly home: string;
  /** The label from `projects.json`, used when `mac.json` names none. */
  readonly fallbackSelf: string;
  readonly now: number;
  readonly previous: unknown;
  readonly baseBytes: number;
}): Promise<OtherMacsDocument> => {
  const { run, home, now, previous, baseBytes } = options;
  const last = lastDocument(previous);
  const done = (
    macs: ReadonlyArray<OtherMacEntry>,
    source: OtherMacsDocument["otherMacsSource"],
    failures: number,
    unlisted: number,
  ): OtherMacsDocument => {
    const { kept, omitted } = fitOtherMacs(macs, baseBytes);
    return {
      otherMacs: kept,
      otherMacsSource: source,
      otherMacsOmitted: omitted,
      otherMacsUnlisted: unlisted,
      otherMacsFailures: failures,
    };
  };
  const fail = (errorCategory: ErrorCategory): OtherMacsDocument =>
    done(
      last?.macs ?? [],
      { ok: false, at: now, errorCategory },
      Math.min(MAX_FAILURES, (last?.failures ?? 0) + 1),
      last?.unlisted ?? 0,
    );
  try {
    if (last !== undefined && last.at <= now && now - last.at < waitAfter(last.failures)) {
      const source =
        isRow(previous) && isRow(previous.otherMacsSource) ? previous.otherMacsSource : {};
      return done(
        last.macs,
        {
          ok: source.ok === true,
          at: last.at,
          errorCategory:
            typeof source.errorCategory === "string"
              ? (source.errorCategory as ErrorCategory)
              : null,
        },
        last.failures,
        last.unlisted,
      );
    }
    const self = (await readMacLabel(home)) ?? options.fallbackSelf;
    const known = await readKnownMacs(home, self);
    if (known.length === 0) return fail("not-configured");
    const read = await readOtherMacs({ run, self, known, now });
    if (!read.ok) return fail(read.errorCategory);
    return done(
      read.macs.flatMap(({ mac, ageMs, snapshot }) => {
        // The snapshot cannot say "no answer" for these two, so a Mac that sent no crew rows at all,
        // or no kit commit, Orca version or install, is shown as not collected, not as no and none.
        const noInstall = !mac.installDone && mac.kitCommit === null && mac.orcaVersion === null;
        const entry = cleanEntry({
          ...mac,
          ageMs,
          installDone: noInstall ? null : mac.installDone,
          crewsSignedIn: snapshot.crews.length === 0 ? null : mac.crewsSignedIn,
        });
        return entry === undefined ? [] : [entry];
      }),
      { ok: true, at: now, errorCategory: null },
      0,
      read.unlisted,
    );
  } catch {
    return fail("failed");
  }
};
