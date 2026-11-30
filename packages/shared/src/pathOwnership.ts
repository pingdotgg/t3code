import { isAbsolutePath, isWindowsAbsolutePath, workspaceRelativeFilePath } from "./path.ts";

export type PathOwnerOs = "darwin" | "linux" | "windows" | "unknown";

export interface PathOwnershipRoot<TEnvironmentId extends string = string> {
  readonly environmentId: TEnvironmentId;
  readonly root: string;
  /** Checkouts are the project's copies, so paths map between them; other folders only claim paths. */
  readonly isCheckout: boolean;
}

export interface PathOwnershipInput<TEnvironmentId extends string = string> {
  readonly path: string;
  readonly threadEnvironmentId: TEnvironmentId;
  readonly threadOs: PathOwnerOs;
  /** The machine the user views from; null in a plain browser or on a phone. */
  readonly viewingEnvironmentId: TEnvironmentId | null;
  readonly viewingOs: PathOwnerOs;
  /** Every folder of the thread's project, on every machine. */
  readonly roots: ReadonlyArray<PathOwnershipRoot<TEnvironmentId>>;
}

export type PathOwnership<TEnvironmentId extends string = string> =
  | { readonly kind: "env"; readonly environmentId: TEnvironmentId; readonly path: string }
  | { readonly kind: "foreign"; readonly environmentId: TEnvironmentId | null };

function styleFits(path: string, os: PathOwnerOs): boolean {
  if (os === "unknown") return true;
  return isWindowsAbsolutePath(path) === (os === "windows");
}

function relativeDepth(relativePath: string): number {
  return relativePath === "." ? 0 : relativePath.split("/").length;
}

interface RootMatch<TEnvironmentId extends string> {
  readonly root: PathOwnershipRoot<TEnvironmentId>;
  readonly relativePath: string;
}

/** The innermost root holding `path`; on a tie between machines the thread's machine wins. */
function innermostRoot<TEnvironmentId extends string>(
  path: string,
  roots: ReadonlyArray<PathOwnershipRoot<TEnvironmentId>>,
  threadEnvironmentId: TEnvironmentId,
): RootMatch<TEnvironmentId> | null {
  let best: RootMatch<TEnvironmentId> | null = null;
  for (const root of roots) {
    // A drive path never lives under a POSIX root, nor the reverse.
    if (isWindowsAbsolutePath(root.root) !== isWindowsAbsolutePath(path)) continue;
    const relativePath = workspaceRelativeFilePath(path, root.root);
    if (relativePath === null) continue;
    const depth = relativeDepth(relativePath);
    const bestDepth = best === null ? Infinity : relativeDepth(best.relativePath);
    if (depth < bestDepth || (depth === bestDepth && root.environmentId === threadEnvironmentId)) {
      best = { root, relativePath };
    }
  }
  return best;
}

function joinRelative(root: string, relativePath: string): string {
  if (relativePath === ".") return root;
  const windows = isWindowsAbsolutePath(root);
  const base = root.replace(windows ? /[/\\]+$/ : /\/+$/, "");
  return windows ? `${base}\\${relativePath.replaceAll("/", "\\")}` : `${base}/${relativePath}`;
}

/**
 * Which machine an absolute path in a thread belongs to, and the path to open there. A path under
 * another machine's folder maps to this machine's copy, or is foreign when there is no single copy.
 */
export function resolvePathOwnership<TEnvironmentId extends string>(
  input: PathOwnershipInput<TEnvironmentId>,
): PathOwnership<TEnvironmentId> {
  const { path, threadEnvironmentId, viewingEnvironmentId } = input;
  const onThread = { kind: "env", environmentId: threadEnvironmentId, path } as const;
  if (!isAbsolutePath(path)) return onThread;

  const owner = innermostRoot(path, input.roots, threadEnvironmentId);
  let ownerEnvironmentId: TEnvironmentId;
  if (owner !== null) {
    ownerEnvironmentId = owner.root.environmentId;
  } else if (
    viewingEnvironmentId === null ||
    viewingEnvironmentId === threadEnvironmentId ||
    styleFits(path, input.threadOs)
  ) {
    return onThread;
  } else if (styleFits(path, input.viewingOs)) {
    ownerEnvironmentId = viewingEnvironmentId;
  } else {
    return { kind: "foreign", environmentId: null };
  }

  if (ownerEnvironmentId === viewingEnvironmentId) {
    return { kind: "env", environmentId: viewingEnvironmentId, path };
  }

  if (viewingEnvironmentId !== null) {
    const ownerCheckout = innermostRoot(
      path,
      input.roots.filter((root) => root.isCheckout && root.environmentId === ownerEnvironmentId),
      threadEnvironmentId,
    );
    const localCheckouts = input.roots.filter(
      (root) => root.isCheckout && root.environmentId === viewingEnvironmentId,
    );
    // Two local copies leave no single answer, so neither is guessed.
    if (ownerCheckout !== null && localCheckouts.length === 1) {
      return {
        kind: "env",
        environmentId: viewingEnvironmentId,
        path: joinRelative(localCheckouts[0]!.root, ownerCheckout.relativePath),
      };
    }
  }

  return ownerEnvironmentId === threadEnvironmentId
    ? onThread
    : { kind: "foreign", environmentId: ownerEnvironmentId };
}
