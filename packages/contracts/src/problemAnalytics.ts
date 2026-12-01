import * as Schema from "effect/Schema";

/** The Gils Analytics proxy routes a client batch can take (SDK transport: batch, beacon, delete). */
export const ProblemAnalyticsRoute = Schema.Literals(["batch", "beacon", "delete"]);
export type ProblemAnalyticsRoute = typeof ProblemAnalyticsRoute.Type;

/** A client's analytics post, handed on unread: the Worker behind the server validates it. */
export const ProblemAnalyticsForwardInput = Schema.Struct({
  route: ProblemAnalyticsRoute,
  body: Schema.Unknown,
});
export type ProblemAnalyticsForwardInput = typeof ProblemAnalyticsForwardInput.Type;

/** `status` 0 means the server could not reach the Worker or is not set up for it. */
export const ProblemAnalyticsForwardResult = Schema.Struct({
  status: Schema.Number,
  body: Schema.Unknown,
});
export type ProblemAnalyticsForwardResult = typeof ProblemAnalyticsForwardResult.Type;
