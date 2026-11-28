// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import type {
  FilesystemPlace,
  FilesystemPlaceKind,
  FilesystemPlacesResult,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";

import type { BoundedFsCall } from "./boundedFsCall.ts";

const PLACE_PROBE_TIMEOUT = Duration.millis(800);
const MAX_CONCURRENT_PLACE_PROBES = 2;

// APFS system volumes macOS may mount under /Volumes; Finder never shows them.
const HIDDEN_DARWIN_VOLUMES = new Set([
  "Recovery",
  "Preboot",
  "VM",
  "Update",
  "xarts",
  "iSCPreboot",
]);

const LINUX_MOUNT_INFO_PATH = "/proc/self/mountinfo";
// Kernel, memory and packaging filesystems that are never a user's disk.
const PSEUDO_FILESYSTEM_TYPES = new Set([
  "autofs",
  "binfmt_misc",
  "bpf",
  "configfs",
  "debugfs",
  "devpts",
  "devtmpfs",
  "efivarfs",
  "fusectl",
  "hugetlbfs",
  "mqueue",
  "nsfs",
  "overlay",
  "proc",
  "pstore",
  "ramfs",
  "securityfs",
  "squashfs",
  "sysfs",
  "tmpfs",
  "tracefs",
]);
// WSL keeps its own plumbing under /mnt; the Windows drives beside it are real places.
const LINUX_SYSTEM_MOUNT_PREFIXES = ["/mnt/wsl/", "/mnt/wslg/"];

const isPseudoFilesystem = (type: string) =>
  PSEUDO_FILESYSTEM_TYPES.has(type) || type.startsWith("cgroup");

// The kernel escapes space, tab, newline and backslash in mountinfo paths as octal.
const unescapeMountPath = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

const isUserMountPoint = (mountPoint: string) =>
  (mountPoint === "/mnt" ||
    mountPoint.startsWith("/mnt/") ||
    mountPoint.startsWith("/media/") ||
    mountPoint.startsWith("/run/media/")) &&
  !LINUX_SYSTEM_MOUNT_PREFIXES.some(
    (prefix) => mountPoint === prefix.slice(0, -1) || mountPoint.startsWith(prefix),
  );

/** Mount points under /mnt, /media and /run/media that hold a real filesystem. */
function parseLinuxUserMounts(mountInfo: string): Array<string> {
  const mountPoints = new Set<string>();
  for (const line of mountInfo.split("\n")) {
    // id parent major:minor root mount-point options [optional...] - type source super-options
    const fields = line.trim().split(" ");
    const separator = fields.indexOf("-", 6);
    const mountPointField = fields[4];
    const type = fields[separator + 1];
    if (separator < 0 || mountPointField === undefined || type === undefined) continue;
    const mountPoint = unescapeMountPath(mountPointField);
    if (isUserMountPoint(mountPoint) && !isPseudoFilesystem(type)) mountPoints.add(mountPoint);
  }
  return [...mountPoints];
}

const naturalOrder = (left: string, right: string) =>
  left.localeCompare(right, undefined, { numeric: true });

const volumePlace = (label: string, path: string): FilesystemPlace => ({
  id: `volume:${path}`,
  label,
  path,
  kind: "volume",
  group: "locations",
});

// Traced by WorkspaceEntries.places.
export const listFilesystemPlaces = Effect.fnUntraced(function* (input: {
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly username: string | null;
  readonly path: Path.Path;
  readonly boundedFsCall: BoundedFsCall;
}) {
  const { homeDir, platform, path, boundedFsCall } = input;
  const isDirectory = (candidate: string) =>
    boundedFsCall(() => NodeFSP.stat(candidate), PLACE_PROBE_TIMEOUT).pipe(
      Effect.map((result) => result.status === "done" && result.value.isDirectory()),
    );
  const listDirectories = (parent: string) =>
    boundedFsCall(() => NodeFSP.readdir(parent, { withFileTypes: true }), PLACE_PROBE_TIMEOUT).pipe(
      Effect.map((result) =>
        result.status === "done"
          ? result.value.filter((dirent) => !dirent.name.startsWith(".") && dirent.name.trim())
          : [],
      ),
    );

  const favoriteCandidates: ReadonlyArray<{
    readonly label: string;
    readonly path: string;
    readonly kind: FilesystemPlaceKind;
  }> = [
    { label: "Desktop", path: path.join(homeDir, "Desktop"), kind: "desktop" },
    { label: "Documents", path: path.join(homeDir, "Documents"), kind: "documents" },
    { label: "Downloads", path: path.join(homeDir, "Downloads"), kind: "downloads" },
    platform === "darwin"
      ? { label: "Movies", path: path.join(homeDir, "Movies"), kind: "movies" }
      : { label: "Videos", path: path.join(homeDir, "Videos"), kind: "movies" },
    { label: "Pictures", path: path.join(homeDir, "Pictures"), kind: "pictures" },
    ...(platform === "darwin"
      ? [{ label: "Applications", path: "/Applications", kind: "applications" } as const]
      : []),
  ];
  const favorites = yield* Effect.forEach(
    favoriteCandidates,
    (candidate) =>
      isDirectory(candidate.path).pipe(
        Effect.map((exists): FilesystemPlace | null =>
          exists ? { id: candidate.kind, ...candidate, group: "favorites" } : null,
        ),
      ),
    { concurrency: MAX_CONCURRENT_PLACE_PROBES },
  );

  const locations: Array<FilesystemPlace> = [];
  if (platform === "darwin") {
    let rootLabel = "/";
    const volumes = yield* Effect.forEach(
      yield* listDirectories("/Volumes"),
      Effect.fnUntraced(function* (dirent) {
        if (HIDDEN_DARWIN_VOLUMES.has(dirent.name) || dirent.name.startsWith("com.apple.")) {
          return null;
        }
        const volumePath = path.join("/Volumes", dirent.name);
        // A mount point is listed as a directory, so a dead network mount is never touched.
        if (dirent.isDirectory()) return volumePlace(dirent.name, volumePath);
        if (!dirent.isSymbolicLink()) return null;
        const target = yield* boundedFsCall(
          () => NodeFSP.realpath(volumePath),
          PLACE_PROBE_TIMEOUT,
        );
        if (target.status !== "done") return null;
        if (target.value === "/") {
          rootLabel = dirent.name;
          return null;
        }
        return (yield* isDirectory(target.value)) ? volumePlace(dirent.name, volumePath) : null;
      }),
      { concurrency: MAX_CONCURRENT_PLACE_PROBES },
    );
    locations.push(
      volumePlace(rootLabel, "/"),
      ...volumes
        .filter((volume) => volume !== null)
        .toSorted((left, right) => naturalOrder(left.label, right.label)),
    );
  } else if (platform === "win32") {
    const drives = yield* Effect.forEach(
      Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:`),
      (drive) =>
        isDirectory(`${drive}\\`).pipe(
          Effect.map((exists) => (exists ? volumePlace(drive, `${drive}\\`) : null)),
        ),
      { concurrency: MAX_CONCURRENT_PLACE_PROBES },
    );
    locations.push(...drives.filter((drive) => drive !== null));
  } else {
    const mountInfo = yield* boundedFsCall(
      () => NodeFSP.readFile(LINUX_MOUNT_INFO_PATH, "utf8"),
      PLACE_PROBE_TIMEOUT,
    );
    let mounts: Array<FilesystemPlace>;
    if (mountInfo.status === "done") {
      mounts = parseLinuxUserMounts(mountInfo.value).map((mountPoint) =>
        volumePlace(path.basename(mountPoint), mountPoint),
      );
    } else {
      // No procfs (some containers and sandboxes): fall back to the usual mount folders.
      const username = input.username ?? path.basename(homeDir);
      const mountParents = ["/mnt", `/media/${username}`, `/run/media/${username}`];
      const listed = yield* Effect.forEach(
        mountParents,
        (parent) =>
          listDirectories(parent).pipe(
            Effect.map((dirents) =>
              dirents
                .filter((dirent) => dirent.isDirectory())
                .map((dirent) => volumePlace(dirent.name, path.join(parent, dirent.name))),
            ),
          ),
        { concurrency: MAX_CONCURRENT_PLACE_PROBES },
      );
      mounts = listed.flat();
    }
    locations.push(
      volumePlace("/", "/"),
      ...mounts.toSorted((left, right) => naturalOrder(left.label, right.label)),
    );
  }

  return {
    homePath: homeDir,
    places: [
      { id: "home", label: "Home", path: homeDir, kind: "home", group: "favorites" },
      ...favorites.filter((favorite) => favorite !== null),
      ...locations,
    ],
  } satisfies FilesystemPlacesResult;
});
