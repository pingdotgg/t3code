// The read side of `publish.ts`: what the other Macs published. Not wired into the status
// workflow yet; it calls `readOtherMacs` once the Macs section needs it.
import {
  listStatusFiles,
  MAC_LABEL,
  sanitizeSnapshot,
  type Snapshot,
  STATUS_BRANCH,
  STATUS_REPO,
} from "./publish.ts";
import { type ErrorCategory, MAX_STATUS_BYTES, type Run } from "./factory-status.ts";

const MAX_OTHER_MACS = 8;
const FUTURE_SLACK_MS = 5 * 60_000;
const MAX_AGE_MS = 365 * 24 * 60 * 60_000;

/** The shape of `Mac` in `apps/web/src/factory/types.ts`. */
export interface OtherMac {
  readonly label: string;
  readonly snapshotAt: number | null;
  readonly kitCommit: string | null;
  readonly installDone: boolean;
  readonly crewsSignedIn: ReadonlyArray<string>;
  readonly orcaVersion: string | null;
}

export interface OtherMacReading {
  readonly mac: OtherMac;
  /** Milliseconds since the Mac published, never negative. */
  readonly ageMs: number;
  /** The published document, scrubbed again. Still data from elsewhere: a page shows, never obeys. */
  readonly snapshot: Snapshot;
}

/** `file`'s text as a snapshot of the Mac it is named for, or `undefined`. Never throws. */
export const parseOtherMac = (
  file: string,
  body: string,
  now: number,
): OtherMacReading | undefined => {
  try {
    if (Buffer.byteLength(body) > MAX_STATUS_BYTES) return undefined;
    // Rebuilt from known keys, so nothing else in the file, however deep, is ever walked.
    const snapshot = sanitizeSnapshot(JSON.parse(body));
    if (snapshot === undefined || `${snapshot.mac.label}.json` !== file) return undefined;
    const at = snapshot.mac.snapshotAt;
    if (!Number.isSafeInteger(at) || at > now + FUTURE_SLACK_MS || at < now - MAX_AGE_MS) {
      return undefined;
    }
    return { mac: snapshot.mac, ageMs: Math.max(0, now - snapshot.mac.snapshotAt), snapshot };
  } catch {
    return undefined;
  }
};

/**
 * The other Macs' last snapshots, read-only. A file that does not fit is left out; only a failure
 * to list the branch fails the whole read. Never rejects.
 */
export const readOtherMacs = async (options: {
  readonly run: Run;
  /** This Mac's label, which is not read back. */
  readonly self: string;
  /** The Macs this Mac lists as its own. A file on the branch under any other name is never read. */
  readonly known: ReadonlyArray<string>;
  readonly now: number;
}): Promise<
  | {
      readonly ok: true;
      readonly macs: ReadonlyArray<OtherMacReading>;
      /** Files on the branch under a valid Mac name that this Mac does not list. */
      readonly unlisted: number;
    }
  | { readonly ok: false; readonly errorCategory: ErrorCategory }
> => {
  const { run, self, now, known } = options;
  try {
    const listing = await listStatusFiles(run);
    if (!listing.ok) return listing;
    const seen = [...listing.files.keys()]
      .filter((name) => name.endsWith(".json") && MAC_LABEL.test(name.slice(0, -5)))
      .filter((name) => name !== `${self}.json`)
      .sort();
    const listed = new Set(known.map((label) => `${label}.json`));
    const names = seen.filter((name) => listed.has(name)).slice(0, MAX_OTHER_MACS);
    const unlisted = seen.length - seen.filter((name) => listed.has(name)).length;
    const read = await Promise.all(
      names.map(async (name) => {
        const output = await run("gh", [
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${STATUS_REPO}/contents/${name}?ref=${STATUS_BRANCH}`,
        ]).catch(() => undefined);
        return output?.ok === true ? parseOtherMac(name, output.stdout, now) : undefined;
      }),
    );
    return { ok: true, macs: read.filter((entry) => entry !== undefined), unlisted };
  } catch {
    return { ok: false, errorCategory: "failed" };
  }
};
