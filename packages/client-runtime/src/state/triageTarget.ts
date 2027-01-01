import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { HelpTopic } from "../help.ts";

/** Questions only need a regular No project thread. Debugging also needs server triage. */
export function createHelpEnvironmentIdsAtom(input: {
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly scratchWorkspaceRoot?: string | null | undefined;
        readonly environment: {
          readonly capabilities: { readonly triage?: boolean | undefined };
        };
      }
    >
  >;
  readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  return Atom.family((topic: HelpTopic) =>
    Atom.make((get): ReadonlyArray<EnvironmentId> => {
      const next = [...get(input.serverConfigsAtom)]
        .filter(
          ([environmentId, config]) =>
            (topic === "ask"
              ? !!config.scratchWorkspaceRoot
              : config.environment.capabilities.triage === true) &&
            get(input.permissionAtom(environmentId)),
        )
        .map(([environmentId]) => environmentId);
      const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
      return previous !== null &&
        previous.length === next.length &&
        previous.every((environmentId, index) => environmentId === next[index])
        ? previous
        : next;
    }).pipe(Atom.withLabel(`${topic}-environment-ids`)),
  );
}

/** Keep the machine on screen, even when offline, so Debug can offer its terminal command there. */
export function pickHelpEnvironment<Id extends string>(input: {
  readonly onScreen: Id | null;
  /** The web app's own machine. The mobile apps have none. */
  readonly primary?: Id | null;
  readonly connected: ReadonlyArray<Id>;
  readonly eligible: (environmentId: Id) => boolean;
}): Id | null {
  if (input.onScreen !== null) return input.onScreen;
  if (
    input.primary != null &&
    input.connected.includes(input.primary) &&
    input.eligible(input.primary)
  ) {
    return input.primary;
  }
  return input.connected.find(input.eligible) ?? null;
}
