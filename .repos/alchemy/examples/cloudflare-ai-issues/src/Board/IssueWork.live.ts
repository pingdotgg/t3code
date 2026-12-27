import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { Triage } from "../Triage.process.ts";
import { IssueWork } from "./IssueWork.policy.ts";
import { replied, started } from "./Said.ts";

/**
 * What the policy does. It holds Triage, so it is apart from the policy's
 * declaration: the web app imports the declaration (through the board's
 * model), never the process or its tools.
 */
export const IssueWorkLive = IssueWork.toLayer(
  Effect.gen(function* () {
    const triage = yield* Triage;
    return ({ source, event }) =>
      Match.valueTags(event, {
        // The same id however often the event is delivered, so the issue is taken up once.
        IssueReported: () => triage.get(source.id).send(started(source.id), { requestId: "start" }),
        IssueCommented: ({ body, commentId }) =>
          triage.get(source.id).send(replied(body), { requestId: commentId }),
      }).pipe(Effect.orDie);
  }),
);
