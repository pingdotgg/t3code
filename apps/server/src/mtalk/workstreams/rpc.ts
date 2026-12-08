import { WS_METHODS as W, WorkstreamError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Organizer from "./WorkstreamOrganizer.ts";

export const handlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(Organizer.WorkstreamOrganizer);
  const call = <A>(
    run: (s: Organizer.WorkstreamOrganizer["Service"]) => Effect.Effect<A, WorkstreamError>,
  ) =>
    Option.isSome(service)
      ? run(service.value)
      : Effect.fail(new WorkstreamError({ stage: "unsupported" }));
  return {
    [W.mtalkWorkstreamsEvidence]: (input: {
      threadIds?: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.evidence(input.threadIds)),
    [W.mtalkWorkstreamsDigest]: (input: {
      threadIds: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.digest(input.threadIds)),
    [W.mtalkWorkstreamsStatus]: () => call((s) => s.status()),
    [W.mtalkWorkstreamsRename]: (input: { from: string; to: string; merge: boolean }) =>
      call((s) => s.rename(input.from, input.to, input.merge)),
    [W.mtalkWorkstreamsForget]: (input: {
      threads: Parameters<Organizer.WorkstreamOrganizer["Service"]["forget"]>[0];
    }) => call((s) => s.forget(input.threads)),
    [W.mtalkWorkstreamsPlace]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["place"]>[0],
    ) => call((s) => s.place(input)),
    [W.mtalkWorkstreamsBriefRead]: (input: { name: string }) =>
      call((s) => s.briefRead(input.name)),
    [W.mtalkWorkstreamsBriefWrite]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["briefWrite"]>[0],
    ) => call((s) => s.briefWrite(input)),
  };
});
