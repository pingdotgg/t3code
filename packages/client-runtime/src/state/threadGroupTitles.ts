import {
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationV2GenerateThreadGroupNameInput,
  type OrchestrationV2GenerateThreadGroupNameResult,
  sameThreadGroup,
  THREAD_GROUP_NAME_MAX_TITLE_LENGTH,
  THREAD_GROUP_NAME_MAX_TITLES,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { translatableError } from "../errors/translatable.ts";
import { arrayElementsEqual } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { AtomCommand } from "./runtime.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

/** The newest threads' titles, which say best what the group is about now. */
function groupThreadTitles(members: ReadonlyArray<EnvironmentThreadShell>): string[] {
  return [...members]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((thread) =>
      thread.title
        .trim()
        .slice(0, THREAD_GROUP_NAME_MAX_TITLE_LENGTH)
        .replace(/\p{Surrogate}$/u, "")
        .trim(),
    )
    .filter((title) => title.length > 0)
    .slice(-THREAD_GROUP_NAME_MAX_TITLES);
}

/** "Regenerate title" on a thread group: one server names it, and every member is renamed. */
export function createThreadGroupTitleAtoms<GenerateError, SetGroupError>(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, { readonly environment: ExecutionEnvironmentDescriptor }>
  >;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly generateGroupName: AtomCommand<
    Target<OrchestrationV2GenerateThreadGroupNameInput>,
    typeof OrchestrationV2GenerateThreadGroupNameResult.Type,
    GenerateError
  >;
  readonly setGroup: AtomCommand<
    Target<{
      readonly threadId: ThreadId;
      readonly group: ThreadGroup | null;
      readonly expectedGroup: ThreadGroup | null;
    }>,
    unknown,
    SetGroupError
  >;
}) {
  const namingEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next: EnvironmentId[] = [];
    for (const [environmentId, config] of get(input.serverConfigsAtom)) {
      if (
        config.environment.capabilities.threadGroupNameGeneration === true &&
        get(input.connectionPhaseAtom(environmentId)) === "connected"
      ) {
        next.push(environmentId);
      }
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous && arrayElementsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("thread-group-titles:environments"));

  // One pass over the threads serves every heading.
  const nameableGroupIdsAtom = Atom.make((get): ReadonlySet<string> => {
    const namingIds = get(namingEnvironmentIdsAtom);
    const groupIds = new Set<string>();
    if (namingIds.length === 0) return groupIds;
    for (const thread of get(input.threadShellsAtom)) {
      if (thread.group && thread.archivedAt === null && namingIds.includes(thread.environmentId)) {
        groupIds.add(thread.group.id);
      }
    }
    return groupIds;
  }).pipe(Atom.withLabel("thread-group-titles:nameable"));

  const runningGroupIdsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
    Atom.keepAlive,
    Atom.withLabel("thread-group-titles:running"),
  );
  const regeneratingAtom = Atom.family((groupId: string) =>
    Atom.make((get) => get(runningGroupIdsAtom).has(groupId)),
  );

  const canRegenerateAtom = Atom.family((groupId: string) =>
    Atom.make((get) => get(nameableGroupIdsAtom).has(groupId) && !get(regeneratingAtom(groupId))),
  );

  const regenerate = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    group: ThreadGroup,
  ) {
    const liveMembers = () =>
      threadGroupEditTargets(registry.get(input.threadShellsAtom), group.id);
    const members = liveMembers();
    const threadTitles = groupThreadTitles(members);
    const namingIds = registry.get(namingEnvironmentIdsAtom);
    const environmentId = members.find((thread) =>
      namingIds.includes(thread.environmentId),
    )?.environmentId;
    if (environmentId === undefined || threadTitles.length === 0) {
      return yield* Effect.fail(
        translatableError(msg("No connected environment can name this group.")),
      );
    }
    const replacedNames = new Set(members.map((thread) => thread.group!.name));
    const { name } = yield* input.generateGroupName.run(registry, {
      environmentId,
      input: { currentName: group.name, threadTitles },
    });
    // Read again: a member renamed by hand meanwhile keeps its name, and a new member gets this one.
    const results = yield* Effect.forEach(
      liveMembers().flatMap((thread) => {
        const live = thread.group!;
        const next = { ...live, name };
        return replacedNames.has(live.name) && !sameThreadGroup(live, next)
          ? [{ thread, live, next }]
          : [];
      }),
      ({ thread, live, next }) =>
        Effect.exit(
          input.setGroup.run(registry, {
            environmentId: thread.environmentId,
            input: { threadId: thread.id, group: next, expectedGroup: live },
          }),
        ),
      { concurrency: "unbounded" },
    );
    const failure = results.find(Exit.isFailure);
    if (failure) return yield* Effect.failCause(failure.cause);
    return name === group.name ? ("unchanged" as const) : ("renamed" as const);
  });

  const regenerateGroupTitle = {
    label: "environment-data:commands:thread-group:regenerate-title",
    run: (registry: AtomRegistry.AtomRegistry, group: ThreadGroup) =>
      Effect.suspend(() => {
        // The group can have a heading in several sections; a second request changes nothing.
        if (registry.get(runningGroupIdsAtom).has(group.id)) return Effect.interrupt;
        registry.update(runningGroupIdsAtom, (ids) => new Set(ids).add(group.id));
        return regenerate(registry, group).pipe(
          Effect.ensuring(
            Effect.sync(() =>
              registry.update(
                runningGroupIdsAtom,
                (ids) => new Set([...ids].filter((id) => id !== group.id)),
              ),
            ),
          ),
        );
      }),
  };

  return {
    /** Whether any member, in any section or hidden by a filter, is on a server that can name the group. */
    canRegenerateAtom,
    /** Whether the group's name is being generated. */
    regeneratingAtom,
    regenerateGroupTitle,
  };
}
