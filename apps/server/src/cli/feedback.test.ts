import { expect, it } from "@effect/vitest";
import { AuthSessionId } from "@t2code/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import { makeCli } from "../binCli.ts";
import { T2_CLI_COMMANDS } from "../feedback/FeedbackReport.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const listedPaths = (command: Command.Command.Any, path: string): ReadonlyArray<string> => [
  path,
  ...command.subcommands.flatMap((group) =>
    group.commands
      .filter((child) => !child.unlisted)
      .flatMap((child) => listedPaths(child, `${path} ${child.name}`)),
  ),
];

it.effect("feedback subjects name every listed t2 command", () =>
  Effect.gen(function* () {
    const cli = yield* makeCli({ cloudEnabled: true });
    expect([...T2_CLI_COMMANDS].sort()).toEqual([...listedPaths(cli, "t2")].sort());
  }),
);
