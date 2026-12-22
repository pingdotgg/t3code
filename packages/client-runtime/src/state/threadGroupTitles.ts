import {
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  sameThreadGroup,
  type ThreadGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentThreadShell } from "./models.ts";
import type { AtomCommand } from "./runtime.ts";
import { threadGroupEditTargets, threadGroupName } from "./threadGroups.ts";

/** "Regenerate title" on a thread group. One server that holds a member names it. */
export function createThreadGroupTitleAtoms<E>(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, { readonly environment: ExecutionEnvironmentDescriptor }>
  >;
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
      const configs = get(input.serverConfigsAtom);
      return threadGroupEditTargets(get(input.threadShellsAtom), groupId).find(
        ({ environmentId }) =>
          configs.get(environmentId)?.environment.capabilities.threadGroupNameGeneration,
      )?.environmentId;
    }),
  );
  return {
    stateAtom: Atom.family((groupId: string) =>
      Atom.make((get) => {
        if (get(runningAtom(groupId))) return "running";
        return get(environmentAtom(groupId)) === undefined ? "unavailable" : "ready";
      }),
    ),
    /** Returns the renames to make. A member whose group was edited meanwhile is left out. */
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
        const before = new Map(members().map((thread) => [thread.id, thread.group]));
        const threadTitles = members().map((thread) => thread.title);
        const generated = yield* input.generateGroupName
          .run(registry, { environmentId, input: { currentName: group.name, threadTitles } })
          .pipe(Effect.ensuring(Effect.sync(() => registry.set(running, false))));
        const name = threadGroupName(generated.name) ?? group.name;
        return members().flatMap((thread) => {
          const next = { ...thread.group!, name };
          const edited = !sameThreadGroup(before.get(thread.id) ?? thread.group, thread.group);
          return edited || sameThreadGroup(thread.group, next) ? [] : [{ thread, group: next }];
        });
      }),
    },
  };
}
