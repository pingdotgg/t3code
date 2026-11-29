import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

interface WorkspacePath {
  readonly canonicalRoot: string | null;
  readonly workspaceRoot: string;
}

type WorkspaceAccess =
  | {
      readonly kind: "registration";
      readonly root: WorkspacePath | undefined;
      readonly tracked: ReadonlyArray<WorkspacePath>;
    }
  | { readonly kind: "removal"; readonly root: WorkspacePath };

export function make(path: Path.Path) {
  const active = new Map<Deferred.Deferred<void>, WorkspaceAccess>();

  const paths = (root: WorkspacePath) => [
    root.workspaceRoot,
    root.canonicalRoot ?? root.workspaceRoot,
  ];
  const matchPaths = (
    left: WorkspacePath,
    right: WorkspacePath,
    match: (left: string, right: string) => boolean,
  ) => paths(left).some((leftRoot) => paths(right).some((rightRoot) => match(leftRoot, rightRoot)));
  const contains = (removal: WorkspacePath, registered: WorkspacePath) =>
    registered.canonicalRoot === null ||
    matchPaths(removal, registered, (outer, inner) => isWithinRoot(path, inner, outer));

  const conflictsWithRegistration = (
    removal: WorkspacePath,
    registration: Extract<WorkspaceAccess, { kind: "registration" }>,
  ) =>
    // Unresolved paths could be aliases of the removal tree.
    (registration.root !== undefined && contains(removal, registration.root)) ||
    registration.tracked.some((root) => contains(removal, root));

  const conflicts = (left: WorkspaceAccess, right: WorkspaceAccess) => {
    if (left.kind === "removal") {
      return right.kind === "removal"
        ? contains(left.root, right.root) || contains(right.root, left.root)
        : conflictsWithRegistration(left.root, right);
    }
    if (right.kind === "removal") return conflictsWithRegistration(right.root, left);
    return (
      left.root !== undefined &&
      right.root !== undefined &&
      matchPaths(left.root, right.root, (a, b) => path.relative(a, b) === "")
    );
  };

  const withLock = <A, E, R>(access: WorkspaceAccess, effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        for (;;) {
          const blocker = active.entries().find(([, current]) => conflicts(access, current));
          if (blocker === undefined) break;
          yield* restore(Deferred.await(blocker[0]));
        }
        // Check and claim in one synchronous turn so a waiter can never slip between them.
        active.set(done, access);
        return yield* restore(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => active.delete(done)).pipe(
              Effect.andThen(Deferred.succeed(done, undefined)),
            ),
          ),
        );
      }),
    );

  return { withLock };
}
