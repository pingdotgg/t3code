import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

const Identity = Schema.NullOr(RepositoryIdentity);
const sameIdentity = Schema.toEquivalence(Identity);

/** A project's repository identity, read from its environment's shell. */
export class LiveProjectRepositoryIdentity extends Query.StreamService<LiveProjectRepositoryIdentity>()(
  "project/LiveProjectRepositoryIdentity",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId },
    success: Identity,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // A host without client-runtime's shells, such as a component test, knows no project.
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      return ({ environmentId, projectId }) =>
        Option.match(shells, {
          onNone: () => Stream.make(null),
          onSome: (shells) =>
            shells.changes(environmentId).pipe(
              Stream.map((state) =>
                Option.match(state.snapshot, {
                  onNone: () => null,
                  onSome: (shell) =>
                    shell.projects.find((project) => project.id === projectId)
                      ?.repositoryIdentity ?? null,
                }),
              ),
              Stream.changesWith(sameIdentity),
            ),
        });
    }),
  );
}
