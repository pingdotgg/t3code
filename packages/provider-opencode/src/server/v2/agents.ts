import type { OpenCodeClient } from "@opencode/client/effect";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

interface AgentRole {
  readonly id: string;
  readonly mode: "subagent" | "primary" | "all";
  readonly hidden: boolean;
}

/** OpenCode lists the agent it runs by default first. */
export const primaryAgents = <A extends AgentRole>(agents: ReadonlyArray<A>) =>
  agents.filter((agent) => !agent.hidden && agent.mode !== "subagent");

export const offersAgent = (agents: ReadonlyArray<AgentRole>, picked: string) =>
  primaryAgents(agents).some((agent) => agent.id === picked);

/**
 * A cold project lists its own agents seconds after the built-in ones, so a missing pick is only
 * gone once the wait ends. OpenCode holds a prompt just as long, so an offered pick loses nothing.
 */
export const listAgents = Effect.fnUntraced(function* (
  client: OpenCodeClient,
  directory: string,
  picked: string | undefined,
) {
  const list = client.agent.list({ location: { directory } }).pipe(Effect.map(({ data }) => data));
  let last: Effect.Success<typeof list> = [];
  return yield* list.pipe(
    Effect.tap((agents) =>
      Effect.sync(() => {
        last = agents;
      }),
    ),
    Effect.repeat({
      until: (agents) => agents.length > 0 && (picked === undefined || offersAgent(agents, picked)),
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.timeout("5 seconds"),
    Effect.catchTags({
      TimeoutError: (error) => (last.length > 0 ? Effect.succeed(last) : Effect.fail(error)),
    }),
  );
});
