import * as Effect from "effect/Effect";

// Read by the CLI's runMain teardown: a SIGTERM stops a running server cleanly, but interrupts a one-shot command.
let serverRunning = false;

export const markServerRunning = Effect.sync(() => {
  serverRunning = true;
});

export const isServerRunning = () => serverRunning;
