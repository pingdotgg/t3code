// Written the way an agent with only the skill would write it.
// oxlint-disable effecttsgo/global-date-in-effect
// The mistake the replay case exists for: the time is read by the body, so a replay reads it again.
const { workflow, wait, stop } = Dum-E;

export default [
  workflow(
    "stamp",
    { version: 1, payload: Schema.Struct({ label: Schema.String }), returns: Schema.String },
    Effect.fn(function* (payload) {
      const time = Date.now();
      const signal = yield* wait("go", { returns: Schema.String });
      if (Option.isNone(signal)) return yield* stop("no signal");
      return `${payload.label}:${time}:${signal.value}`;
    }),
  ),
];
