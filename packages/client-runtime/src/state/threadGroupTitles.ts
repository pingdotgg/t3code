import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { AtomCommand } from "./runtime.ts";
import { threadGroupEditTargets, threadGroupName } from "./threadGroups.ts";

/** "Regenerate title" on a thread group. One connected server that holds a member names it. */
export function createThreadGroupTitleAtoms<E>(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly generateGroupName: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly currentName: string; readonly threadTitles: string[] };
    },
    { readonly name: string },
    E
  >;
}) {
  const runningAtom = Atom.family((_groupId: string) => Atom.make(false).pipe(Atom.keepAlive));
  const environmentAtom = Atom.family((groupId: string) =>
    Atom.make((get) => {
      const presentations = get(input.presentationsAtom);
      return threadGroupEditTargets(get(input.threadShellsAtom), groupId).find((thread) => {
        const server = presentations.get(thread.environmentId);
        return (
          server?.connection.phase === "connected" &&
          server.serverConfig?.environment.capabilities.threadGroupNameGeneration
        );
      })?.environmentId;
    }),
  );
  return {
    stateAtom: Atom.family((groupId: string) =>
      Atom.make((get) => {
        if (get(runningAtom(groupId))) return "running";
        return get(environmentAtom(groupId)) === undefined ? "unavailable" : "ready";
      }),
    ),
    /** Returns the renames to make. A group renamed by hand meanwhile keeps that name. */
    regenerate: {
      label: "environment-data:commands:thread-group:regenerate-title",
      run: Effect.fn("ThreadGroupTitles.regenerate")(function* (
        registry: AtomRegistry.AtomRegistry,
        group: ThreadGroup,
      ) {
        const members = () =>
          threadGroupEditTargets(registry.get(input.threadShellsAtom), group.id);
        const running = runningAtom(group.id);
        const environmentId = registry.get(environmentAtom(group.id));
        if (environmentId === undefined || registry.get(running)) return [];
        registry.set(running, true);
        const before = new Map(members().map((thread) => [thread.id, thread.group!.name]));
        const threadTitles = members().map((thread) => thread.title);
        const generated = yield* input.generateGroupName
          .run(registry, { environmentId, input: { currentName: group.name, threadTitles } })
          .pipe(Effect.ensuring(Effect.sync(() => registry.set(running, false))));
        const name = threadGroupName(generated.name) ?? group.name;
        const live = members();
        const renamed = live.some(
          ({ id, group }) => before.has(id) && before.get(id) !== group!.name,
        );
        return live.flatMap((thread) =>
          renamed || thread.group!.name === name
            ? []
            : [{ thread, group: { ...thread.group!, name } }],
        );
      }),
    },
  };
}
