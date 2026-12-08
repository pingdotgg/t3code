// @effect-diagnostics nodeBuiltinImport:off - Files here can be gigabytes, and the Digest service only hashes whole buffers.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const ListingEntryType = Schema.Literals(["File", "Directory", "SymbolicLink", "Other"]);
export type ListingEntryType = typeof ListingEntryType.Type;

export const ListingEntry = Schema.Struct({
  path: Schema.String,
  type: ListingEntryType,
  perm: Schema.Number,
  sizeBytes: Schema.Number,
  mtimeSec: Schema.Number,
  linkTarget: Schema.NullOr(Schema.String),
});
export type ListingEntry = typeof ListingEntry.Type;

export class ContainerVolumeInventoryParseError extends Schema.TaggedError<ContainerVolumeInventoryParseError>()(
  "ContainerVolumeInventoryParseError",
  { line: Schema.String },
) {
  override get message(): string {
    return `Could not read this line of the volume listing: ${JSON.stringify(this.line)}. A file name with a tab or a newline in it cannot be listed.`;
  }
}

const VOLUME_PATH = "/v";
const OUT_PATH = "/out";

// `$1` is the volume and `$2` the output folder, so nothing here knows where they are mounted.
// The tab comes from printf because GNU stat does not expand `\t` in a -c format.
const INVENTORY_FUNCTIONS = String.raw`cd "$1" || exit 2
T=$(printf '\t')
rc=0
DBFILES="userdata/statev2.sqlite userdata/statev2.sqlite-wal userdata/statev2.sqlite-shm"
list() {
  ph=$1
  for f in $DBFILES userdata/server-runtime.json; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      stat -c "E$T$ph$T%F$T%a$T%s$T%Y$T%n" "$f" || rc=1
    fi
  done
  for d in userdata/attachments worktrees; do
    if [ -e "$d" ] || [ -L "$d" ]; then
      find "$d" -exec stat -c "E$T$ph$T%F$T%a$T%s$T%Y$T%n" {} + || rc=1
      find "$d" -type l -exec sh -c 'ph=$1; shift; for p; do printf "L\t%s\t%s\t%s\n" "$ph" "$p" "$(readlink "$p")"; done' sh "$ph" {} + || rc=1
    fi
  done
  for f in $DBFILES; do
    if [ -f "$f" ]; then
      h=$(set -- $(sha256sum "$f"); printf %s "$1")
      printf 'H\t%s\t%s\t%s\n' "$ph" "$h" "$f"
    fi
  done
}
# list already covers worktrees and attachments in full, so the tree skips them.
tree() {
  find . \( -path ./worktrees -o -path ./userdata/attachments \) -prune -o -exec stat -c "T$T%F$T%s$T%n" {} + || rc=1
}
others() {
  for f in userdata/state*.sqlite dev/state*.sqlite; do
    if [ -e "$f" ] && [ "$f" != userdata/statev2.sqlite ]; then
      printf 'D\t%s\n' "$f"
    fi
  done
}
`;

export const PROBE_SCRIPT = `${INVENTORY_FUNCTIONS}list B
tree
others
exit $rc
`;

export const COPY_SCRIPT = `${INVENTORY_FUNCTIONS}out=$2
list B
others
mkdir -p "$out/userdata" || rc=1
for f in $DBFILES userdata/server-runtime.json; do
  if [ -e "$f" ] || [ -L "$f" ]; then cp -Pp "$f" "$out/userdata/" || rc=1; fi
done
if [ -e userdata/attachments ] || [ -L userdata/attachments ]; then cp -RPp userdata/attachments "$out/userdata/" || rc=1; fi
if [ -e worktrees ] || [ -L worktrees ]; then cp -RPp worktrees "$out/" || rc=1; fi
list A
exit $rc
`;

export const buildDockerRunArgs = (input: {
  readonly volume: string;
  readonly image: string;
  readonly script: string;
  readonly outDir?: string | undefined;
}): ReadonlyArray<string> => [
  "run",
  "--rm",
  "--pull",
  "never",
  "--network",
  "none",
  "--read-only",
  "-v",
  `${input.volume}:${VOLUME_PATH}:ro`,
  ...(input.outDir === undefined ? [] : ["-v", `${input.outDir}:${OUT_PATH}`]),
  input.image,
  "sh",
  "-c",
  input.script,
  "sh",
  VOLUME_PATH,
  ...(input.outDir === undefined ? [] : [OUT_PATH]),
];

export interface Inventory {
  readonly entries: ReadonlyArray<ListingEntry>;
  readonly hashes: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
}

export interface VolumeTreeEntry {
  readonly path: string;
  readonly type: ListingEntryType;
  readonly sizeBytes: number;
}

export interface ParsedInventory {
  readonly before: Inventory;
  readonly after: Inventory;
  readonly tree: ReadonlyArray<VolumeTreeEntry>;
  readonly treeRootListed: boolean;
  readonly otherDatabases: ReadonlyArray<string>;
}

const entryTypeOf = (description: string): ListingEntryType => {
  switch (description) {
    case "regular file":
    case "regular empty file":
      return "File";
    case "directory":
      return "Directory";
    case "symbolic link":
      return "SymbolicLink";
    default:
      return "Other";
  }
};

export const compareText = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export const byPath = (left: { readonly path: string }, right: { readonly path: string }) =>
  compareText(left.path, right.path);

export const parseInventory = Effect.fn("containerVolume.parseInventory")(function* (
  output: string,
) {
  const phases = {
    B: {
      entries: new Map<string, ListingEntry>(),
      hashes: [] as Array<Inventory["hashes"][number]>,
    },
    A: {
      entries: new Map<string, ListingEntry>(),
      hashes: [] as Array<Inventory["hashes"][number]>,
    },
  };
  const otherDatabases: Array<string> = [];
  const tree: Array<VolumeTreeEntry> = [];
  let treeRootListed = false;
  const phaseOf = (value: string | undefined) =>
    value === "B" || value === "A" ? phases[value] : undefined;

  for (const line of output.split("\n")) {
    if (line === "") continue;
    const fail = () => new ContainerVolumeInventoryParseError({ line });
    const fields = line.split("\t");
    switch (fields[0]) {
      case "E": {
        const [, phaseName, description, perm, size, mtime, entryPath] = fields;
        const phase = phaseOf(phaseName);
        if (
          fields.length !== 7 ||
          phase === undefined ||
          description === undefined ||
          entryPath === undefined ||
          entryPath === "" ||
          !/^[0-7]+$/.test(perm ?? "") ||
          !/^\d+$/.test(size ?? "") ||
          !/^-?\d+$/.test(mtime ?? "")
        ) {
          return yield* fail();
        }
        phase.entries.set(entryPath, {
          path: entryPath,
          type: entryTypeOf(description),
          perm: Number.parseInt(perm as string, 8) & 0o777,
          sizeBytes: Number(size),
          mtimeSec: Number(mtime),
          linkTarget: null,
        });
        break;
      }
      case "L": {
        const [, phaseName, entryPath, target] = fields;
        const phase = phaseOf(phaseName);
        const entry = entryPath === undefined ? undefined : phase?.entries.get(entryPath);
        if (
          fields.length !== 4 ||
          phase === undefined ||
          entry === undefined ||
          target === undefined
        ) {
          return yield* fail();
        }
        phase.entries.set(entry.path, { ...entry, linkTarget: target });
        break;
      }
      case "H": {
        const [, phaseName, sha256, entryPath] = fields;
        const phase = phaseOf(phaseName);
        if (
          fields.length !== 4 ||
          phase === undefined ||
          !/^[0-9a-f]{64}$/.test(sha256 ?? "") ||
          entryPath === undefined ||
          entryPath === ""
        ) {
          return yield* fail();
        }
        phase.hashes.push({ path: entryPath, sha256: sha256 as string });
        break;
      }
      case "T": {
        const [, description, size, entryPath] = fields;
        if (
          fields.length !== 4 ||
          description === undefined ||
          !/^\d+$/.test(size ?? "") ||
          entryPath === undefined ||
          (entryPath !== "." && !entryPath.startsWith("./"))
        ) {
          return yield* fail();
        }
        if (entryPath === ".") {
          treeRootListed = true;
        } else {
          tree.push({
            path: entryPath.slice(2),
            type: entryTypeOf(description),
            sizeBytes: Number(size),
          });
        }
        break;
      }
      case "D": {
        if (fields.length !== 2 || fields[1] === undefined || fields[1] === "") {
          return yield* fail();
        }
        otherDatabases.push(fields[1]);
        break;
      }
      default:
        return yield* fail();
    }
  }

  const inventoryOf = (phase: (typeof phases)["B"]): Inventory => ({
    entries: [...phase.entries.values()].sort(byPath),
    hashes: [...phase.hashes].sort(byPath),
  });
  return {
    before: inventoryOf(phases.B),
    after: inventoryOf(phases.A),
    tree: tree.sort(byPath),
    treeRootListed,
    otherDatabases: [...otherDatabases].sort(),
  };
});

const renderInventory = (
  inventory: Inventory,
  options: { readonly dropDirectoryMtime: boolean },
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  for (const entry of inventory.entries) {
    const mtime = options.dropDirectoryMtime && entry.type === "Directory" ? 0 : entry.mtimeSec;
    lines.push(`E\t${entry.type}\t${entry.perm}\t${entry.sizeBytes}\t${mtime}\t${entry.path}`);
    if (entry.linkTarget !== null) lines.push(`L\t${entry.path}\t${entry.linkTarget}`);
  }
  for (const hash of inventory.hashes) lines.push(`H\t${hash.sha256}\t${hash.path}`);
  return lines;
};

export const inventoriesMatch = (left: Inventory, right: Inventory): boolean => {
  const render = (inventory: Inventory) =>
    renderInventory(inventory, { dropDirectoryMtime: false }).join("\n");
  return render(left) === render(right);
};

export const probeDigest = (
  inventory: Inventory,
  otherDatabases: ReadonlyArray<string>,
): string => {
  const lines = [
    ...renderInventory(inventory, { dropDirectoryMtime: true }),
    ...otherDatabases.map((entry) => `D\t${entry}`),
  ].sort();
  return NodeCrypto.createHash("sha256").update(lines.join("\n")).digest("hex");
};

export interface ListingDifferences {
  readonly missing: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  readonly modifiedAfterCopy: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
}

const entriesMatch = (expected: ListingEntry, actual: ListingEntry): boolean => {
  if (expected.type !== actual.type) return false;
  // A symlink's own mode is not meaningful and differs between Linux and macOS.
  if (expected.type === "SymbolicLink") return expected.linkTarget === actual.linkTarget;
  if (expected.perm !== actual.perm) return false;
  if (expected.type === "File") return expected.sizeBytes === actual.sizeBytes;
  return true;
};

/**
 * `rootGitFileExempt` is for worktree trees: a repair of a linked worktree rewrites the `.git`
 * pointer file to a Mac path, so only its existence and type are compared. HEAD is not compared
 * at all, because a linked worktree's HEAD lives in the main repo, not in the volume.
 */
export const compareListings = (
  expected: ReadonlyArray<ListingEntry>,
  actual: ReadonlyArray<ListingEntry>,
  options: { readonly createdAtSec?: number | undefined; readonly rootGitFileExempt?: boolean },
): ListingDifferences => {
  const actualByPath = new Map(actual.map((entry) => [entry.path, entry]));
  const expectedPaths = new Set(expected.map((entry) => entry.path));
  const missing: Array<string> = [];
  const changed: Array<string> = [];
  const modifiedAfterCopy: Array<string> = [];
  for (const entry of expected) {
    const found = actualByPath.get(entry.path);
    if (found === undefined) {
      missing.push(entry.path);
    } else if (
      options.rootGitFileExempt === true &&
      entry.path === ".git" &&
      entry.type === "File"
    ) {
      if (found.type !== "File") changed.push(entry.path);
    } else if (entriesMatch(entry, found)) {
      continue;
    } else if (
      entry.type === "File" &&
      found.type === "File" &&
      options.createdAtSec !== undefined &&
      found.mtimeSec > options.createdAtSec
    ) {
      modifiedAfterCopy.push(entry.path);
    } else {
      changed.push(entry.path);
    }
  }
  const extra = actual.filter((entry) => !expectedPaths.has(entry.path)).map((entry) => entry.path);
  return {
    missing: missing.sort(),
    changed: changed.sort(),
    modifiedAfterCopy: modifiedAfterCopy.sort(),
    extra: extra.sort(),
  };
};

/**
 * Pairs of paths that a Linux volume can hold side by side but a default macOS disk cannot,
 * because APFS ignores letter case and Unicode normalization when it compares names.
 */
export const findCaseCollisions = (
  entries: ReadonlyArray<{ readonly path: string }>,
): Array<readonly [string, string]> => {
  const firstByFolded = new Map<string, string>();
  const pairs: Array<readonly [string, string]> = [];
  for (const entry of entries) {
    const folded = entry.path.normalize("NFC").toLowerCase();
    const first = firstByFolded.get(folded);
    if (first === undefined) firstByFolded.set(folded, entry.path);
    else pairs.push([first, entry.path]);
  }
  return pairs;
};

export const hashFile = Effect.fn("containerVolume.hashFile")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stream(file).pipe(
    Stream.runFold(
      () => NodeCrypto.createHash("sha256"),
      (hash, chunk) => hash.update(chunk),
    ),
    Effect.map((hash) => hash.digest("hex")),
  );
});

/**
 * Lists `relRoot` (relative to `base`) and everything under it with the same shape as the
 * volume's listing. It never follows a symlink. With `relRoot` empty the root itself is left out.
 */
export const walkMacEntries = Effect.fn("containerVolume.walkMacEntries")(function* (
  base: string,
  relRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: Array<ListingEntry> = [];

  const describe = Effect.fn("containerVolume.describeEntry")(function* (rel: string) {
    const info = yield* fs.lstat(path.join(base, rel)).pipe(Effect.option);
    if (Option.isNone(info)) return Option.none<ListingEntry>();
    const type: ListingEntryType =
      info.value.type === "File" ||
      info.value.type === "Directory" ||
      info.value.type === "SymbolicLink"
        ? info.value.type
        : "Other";
    const linkTarget = type === "SymbolicLink" ? yield* fs.readLink(path.join(base, rel)) : null;
    return Option.some<ListingEntry>({
      path: rel,
      type,
      perm: info.value.mode & 0o777,
      sizeBytes: Number(info.value.size),
      mtimeSec: Math.floor(
        Option.match(info.value.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }) /
          1000,
      ),
      linkTarget,
    });
  });

  const pending: Array<string> = [relRoot];
  while (pending.length > 0) {
    const rel = pending.pop() as string;
    if (rel !== "") {
      const entry = yield* describe(rel);
      if (Option.isNone(entry)) continue;
      entries.push(entry.value);
      if (entry.value.type !== "Directory") continue;
    }
    const names = yield* fs
      .readDirectory(path.join(base, rel))
      .pipe(Effect.orElseSucceed(() => []));
    for (const name of names) pending.push(rel === "" ? name : `${rel}/${name}`);
  }
  return entries.sort(byPath);
});
