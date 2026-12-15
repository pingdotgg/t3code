import {
  type EnvironmentId,
  MoorageWorkList,
  MoorageWorkRead,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The Work an environment keeps. Use it only for the server that keeps Products: Work lives beside
 * them. The list holds each item's summary; `item` reads one whole when it is opened.
 */
export function createMoorageWorkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-work:changes",
    tag: WS_METHODS.moorageWorkSubscribe,
  });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => change.revision,
      }),
    ),
  );
  /** Read again after every change; the last answer is kept for when the server is away. */
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-work:list",
    tag: WS_METHODS.moorageWorkList,
    persistence: persistQuery(MoorageWorkList),
    refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
  });
  // Keyed by text, so the same item on the same server is one atom.
  const touched = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, number] = key.split("\n") as [EnvironmentId, string];
      const read = Option.getOrNull(AsyncResult.value(get(list({ environmentId, input: {} }))));
      return read?.items.find((item) => item.number === Number(number))?.touched ?? null;
    }),
  );

  return {
    list,
    /** One item whole, read again whenever the list says it changed. */
    item: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-work:item",
      tag: WS_METHODS.moorageWorkGet,
      persistence: persistQuery(MoorageWorkRead),
      refreshTrigger: ({ environmentId, input }) => touched(`${environmentId}\n${input.number}`),
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:create",
      tag: WS_METHODS.moorageWorkCreate,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:update",
      tag: WS_METHODS.moorageWorkUpdate,
    }),
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:decide",
      tag: WS_METHODS.moorageWorkDecide,
    }),
    markDone: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:mark-done",
      tag: WS_METHODS.moorageWorkMarkDone,
    }),
    addNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:add-note",
      tag: WS_METHODS.moorageWorkAddNote,
    }),
    setMilestone: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:set-milestone",
      tag: WS_METHODS.moorageWorkSetMilestone,
    }),
    saveMilestone: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:save-milestone",
      tag: WS_METHODS.moorageWorkSaveMilestone,
    }),
    tie: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:tie",
      tag: WS_METHODS.moorageWorkTie,
    }),
    untie: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-work:untie",
      tag: WS_METHODS.moorageWorkUntie,
    }),
  };
}
