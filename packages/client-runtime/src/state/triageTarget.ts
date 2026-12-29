import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

/** The machines whose server has triage and lets this client start it, connected or not. */
export function createTriageEnvironmentIdsAtom(input: {
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<
      EnvironmentId,
      { readonly environment: { readonly capabilities: { readonly triage?: boolean | undefined } } }
    >
  >;
  readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  return Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next = [...get(input.serverConfigsAtom)]
      .filter(
        ([environmentId, config]) =>
          config.environment.capabilities.triage === true &&
          get(input.permissionAtom(environmentId)),
      )
      .map(([environmentId]) => environmentId);
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      previous.every((environmentId, index) => environmentId === next[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("triage-environment-ids"));
}

/**
 * The machine triage runs on: the one on screen, else the primary if it is
 * connected and can start triage, else the first connected machine that can.
 * Without No project threads the action still shows and explains the terminal
 * fallback, so this does not check for them.
 */
export function pickTriageEnvironment<Id extends string>(input: {
  readonly onScreen: Id | null;
  /** The web app's own machine. The mobile apps have none. */
  readonly primary?: Id | null;
  readonly connected: ReadonlyArray<Id>;
  readonly canTriage: (environmentId: Id) => boolean;
}): Id | null {
  if (input.onScreen !== null) return input.onScreen;
  if (
    input.primary != null &&
    input.connected.includes(input.primary) &&
    input.canTriage(input.primary)
  ) {
    return input.primary;
  }
  return input.connected.find(input.canTriage) ?? null;
}
