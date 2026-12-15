import {
  type MoorageWorkActor,
  type MoorageWorkAddNoteInput,
  type MoorageWorkCreateInput,
  type MoorageWorkDecideInput,
  MoorageWorkGetInput,
  type MoorageWorkMarkDoneInput,
  type MoorageWorkPutInput,
  type MoorageWorkRecordLandingInput,
  type MoorageWorkRecordMergedInput,
  type MoorageWorkRemoveInput,
  type MoorageWorkSaveMilestoneInput,
  type MoorageWorkSetMilestoneInput,
  type MoorageWorkTieInput,
  MoorageWorkUnavailableError,
  type MoorageWorkUntieInput,
  type MoorageWorkUpdateInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { keepsProducts } from "../products/home.ts";
import * as WorkStore from "./WorkStore.ts";

/** A call over the app's connection is the server's own person; agents use the Work tools. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.work.*`. They answer also where the storage is not open. */
export const makeWorkRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(WorkStore.WorkStore);
  const missing = new MoorageWorkUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: WorkStore.WorkStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageWorkUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  return {
    [WS_METHODS.moorageWorkList]: () => withStore((service) => service.list),
    [WS_METHODS.moorageWorkSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageWorkGet]: (input: typeof MoorageWorkGetInput.Type) =>
      withStore((service) => service.get(input.number)),
    [WS_METHODS.moorageWorkCreate]: (input: MoorageWorkCreateInput) =>
      withStore((service) => service.create(input, PERSON)),
    [WS_METHODS.moorageWorkUpdate]: (input: MoorageWorkUpdateInput) =>
      withStore((service) => service.update(input, PERSON)),
    [WS_METHODS.moorageWorkDecide]: (input: MoorageWorkDecideInput) =>
      withStore((service) => service.decide(input, PERSON)),
    [WS_METHODS.moorageWorkMarkDone]: (input: MoorageWorkMarkDoneInput) =>
      withStore((service) => service.markDone(input, PERSON)),
    [WS_METHODS.moorageWorkRecordLanding]: (input: MoorageWorkRecordLandingInput) =>
      withStore((service) => service.recordLanding(input, PERSON)),
    [WS_METHODS.moorageWorkRecordMerged]: (input: MoorageWorkRecordMergedInput) =>
      withStore((service) => service.recordMerged(input, PERSON)),
    [WS_METHODS.moorageWorkAddNote]: (input: MoorageWorkAddNoteInput) =>
      withStore((service) => service.addNote(input, PERSON)),
    [WS_METHODS.moorageWorkSetMilestone]: (input: MoorageWorkSetMilestoneInput) =>
      withStore((service) => service.setMilestone(input)),
    [WS_METHODS.moorageWorkSaveMilestone]: (input: MoorageWorkSaveMilestoneInput) =>
      withStore((service) => service.saveMilestone(input)),
    [WS_METHODS.moorageWorkPut]: (input: MoorageWorkPutInput) =>
      withStore((service) => service.put(input, PERSON)),
    [WS_METHODS.moorageWorkRemove]: (input: MoorageWorkRemoveInput) =>
      withStore((service) => service.remove(input, PERSON)),
    [WS_METHODS.moorageWorkTie]: (input: MoorageWorkTieInput) =>
      withStore((service) => service.tie(input, PERSON)),
    [WS_METHODS.moorageWorkUntie]: (input: MoorageWorkUntieInput) =>
      withStore((service) => service.untie(input)),
  };
});
