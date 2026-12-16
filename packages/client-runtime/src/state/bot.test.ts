import { botThreadId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveBotTarget } from "./bot.ts";

describe("resolveBotTarget", () => {
  const laptop = EnvironmentId.make("environment-laptop");
  const server = EnvironmentId.make("environment-server");
  const desktop = EnvironmentId.make("environment-desktop");
  const target = (environmentId: EnvironmentId) => ({
    environmentId,
    threadId: botThreadId(environmentId),
  });

  it("prefers the chosen machine, then the primary, then the first that offers a bot", () => {
    const resolve = (input: {
      readonly chosen: EnvironmentId | null;
      readonly withBot: ReadonlyArray<EnvironmentId>;
    }) =>
      resolveBotTarget({
        chosenEnvironmentId: input.chosen,
        primaryEnvironmentId: laptop,
        environmentIds: [server, desktop, laptop],
        botOf: (environmentId) =>
          input.withBot.includes(environmentId)
            ? { threadId: botThreadId(environmentId), workspaceRoot: "/bot" }
            : undefined,
      });

    expect(resolve({ chosen: desktop, withBot: [server, desktop, laptop] })).toEqual(
      target(desktop),
    );
    expect(resolve({ chosen: desktop, withBot: [server, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [server, desktop, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [desktop, server] })).toEqual(target(server));
    expect(
      resolve({ chosen: EnvironmentId.make("environment-forgotten"), withBot: [desktop] }),
    ).toEqual(target(desktop));
    expect(resolve({ chosen: null, withBot: [] })).toBeNull();
  });
});
