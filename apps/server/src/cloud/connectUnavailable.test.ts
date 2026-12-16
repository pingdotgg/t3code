import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { allowsConnect } from "../policy/managedLimits.ts";
import { cloudCliOAuthConfig, relayUrlConfig } from "./publicConfig.ts";

const connectEnvironment = {
  T3CODE_RELAY_URL: "https://relay.example.com",
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
};

const listed = (command: Command.Command.Any) =>
  command.subcommands.flatMap((group) =>
    group.commands.filter((child) => !child.unlisted).map((child) => child.name),
  );

it("reports no Connect configuration with the relay variables set", async () => {
  for (const [name, value] of Object.entries(connectEnvironment)) vi.stubEnv(name, value);
  vi.resetModules();
  try {
    const { hasCloudPublicConfig } = await import("./publicConfig.ts");
    assert.isFalse(hasCloudPublicConfig);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.effect("J4 Code never turns T3 Connect on, whatever the environment holds", () =>
  Effect.gen(function* () {
    const provider = ConfigProvider.fromUnknown(connectEnvironment);
    const relay = yield* relayUrlConfig.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
      Effect.flip,
    );
    assert.instanceOf(relay, Config.ConfigError);
    const oauth = yield* cloudCliOAuthConfig.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
      Effect.flip,
    );
    assert.instanceOf(oauth, Config.ConfigError);
    assert.isFalse(allowsConnect({ document: undefined }));
  }),
);

it("lists no connect command and no connect-device", () => {
  const cli = makeCli();
  assert.notInclude(listed(cli), "connect");
  const auth = cli.subcommands.flatMap((group) => group.commands).find((c) => c.name === "auth");
  assert.isDefined(auth);
  assert.notInclude(listed(auth!), "connect-device");
});
