import { ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import type { ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";

type Encoded = typeof ServerConfigSchema.Encoded;
type Environment = Encoded["environment"];

export interface ServerConfigOverrides extends Partial<Omit<Encoded, "environment" | "settings">> {
  readonly environment?: Partial<Omit<Environment, "platform" | "capabilities">> & {
    readonly platform?: Partial<Environment["platform"]>;
    readonly capabilities?: Environment["capabilities"];
  };
  readonly settings?: Encoded["settings"];
}

const decode = Schema.decodeSync(ServerConfigSchema);

/**
 * A whole server config, decoded as the client decodes the wire: the memory environment with
 * no providers and default settings, under `overrides`.
 */
export const serverConfig = (overrides: ServerConfigOverrides = {}): ServerConfigValue => {
  const { environment, settings, ...rest } = overrides;
  return decode({
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace/codething-mvp",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    ...rest,
    environment: {
      environmentId: "local",
      label: "Local",
      serverVersion: "0.0.0-test",
      ...environment,
      platform: { os: "darwin", arch: "arm64", ...environment?.platform },
      capabilities: { repositoryIdentity: true, issues: true, ...environment?.capabilities },
    },
    settings: settings ?? {},
  });
};
