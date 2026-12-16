/**
 * `t3 environment public-url` and `t3 environment tunnel`, and what `t3 status` and `t3 pair` read
 * about public access. They write settings.json, so they work with the server stopped; a running
 * server applies the change as the file is saved.
 */
import {
  PublicAccessSettings,
  PublicAccessTunnelProvider,
  ServerPublicAccess,
  type PublicAccessSettings as PublicAccessSettingsValue,
} from "@t3tools/contracts";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { PUBLIC_ACCESS_STATE_FILE, validatePublicAccess } from "../publicAccess/PublicAccess.ts";
import { tunnelUrlIsStable } from "../publicAccess/tunnelProviders.ts";
import { baseDirFlag } from "./config.ts";
import { readSettingsObject, resolveSettingsPaths, updateSettingsFile } from "./theme.ts";

export class PublicAccessUsageError extends Schema.TaggedError<PublicAccessUsageError>()(
  "PublicAccessUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const decodeSetting = Schema.decodeUnknownOption(PublicAccessSettings);
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(ServerPublicAccess));

export interface CliPublicAccess {
  readonly settingsPath: string;
  readonly setting: PublicAccessSettingsValue | undefined;
  /** What the running server last wrote; absent when it never ran or the file is gone. */
  readonly runtime: ServerPublicAccess | undefined;
  /** The administrator's organization when its policy refuses public access. */
  readonly refusedBy: string | undefined;
  readonly effectiveUrl: string | null;
}

/** The effective URL the way the server resolves it, from settings.json and the server's state file. */
export const readCliPublicAccess = Effect.fn("cli.publicAccess.read")(function* (
  baseDir: Option.Option<string>,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const { settingsPath } = yield* resolveSettingsPaths(baseDir);
  const { settings } = yield* readSettingsObject(settingsPath);
  const setting = Option.getOrUndefined(decodeSetting(settings.publicAccess));
  const runtime = yield* fileSystem
    .readFileString(path.join(path.dirname(settingsPath), PUBLIC_ACCESS_STATE_FILE))
    .pipe(
      Effect.map((text) => Option.getOrUndefined(decodeState(text))),
      Effect.orElseSucceed(() => undefined),
    );
  const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
  const allowed = ManagedLimits.allowsPublicAccess(policy);
  const refusedBy = allowed ? undefined : (policy.document?.organization ?? "Your organization");
  const manual = setting?.url === undefined ? null : normalizePublicUrl(setting.url);
  const effectiveUrl = !allowed
    ? null
    : setting?.tunnel !== undefined
      ? (runtime?.effectiveUrl ?? null)
      : manual?.ok === true
        ? manual.url
        : null;
  return { settingsPath, setting, runtime, refusedBy, effectiveUrl } satisfies CliPublicAccess;
});

const describeTunnel = (state: ServerPublicAccess["tunnel"]) => {
  switch (state.state) {
    case "off":
      return "not running";
    case "starting":
      return `starting ${state.provider}`;
    case "running":
      return `running · ${state.provider}`;
    case "failed":
      return `failed · ${state.error}`;
    case "cli-missing":
      return `${state.provider} is not installed or not on PATH`;
  }
};

/** Rows for `t3 status`. */
export const publicAccessRows = (
  info: CliPublicAccess,
): ReadonlyArray<readonly [string, string]> => {
  if (info.refusedBy !== undefined) {
    return [["Public access", `off · ${info.refusedBy}'s policy does not allow it`]];
  }
  const tunnel = info.setting?.tunnel;
  if (tunnel !== undefined) {
    const state = info.runtime?.tunnel;
    return [
      ["Public access", info.effectiveUrl ?? "tunnel not running"],
      [
        "Tunnel",
        `${tunnel.provider}${tunnel.name === undefined ? "" : ` (${tunnel.name})`} · ${
          state === undefined ? "starts with the server" : describeTunnel(state)
        }`,
      ],
    ];
  }
  return [["Public access", info.effectiveUrl ?? "off"]];
};

export const publicAccessJson = (info: CliPublicAccess) => ({
  publicUrl: info.effectiveUrl,
  refusedByPolicy: info.refusedBy ?? null,
  tunnel:
    info.setting?.tunnel === undefined
      ? null
      : {
          provider: info.setting.tunnel.provider,
          ...(info.runtime === undefined ? {} : { status: info.runtime.tunnel }),
        },
});

const refuseIfPolicy = Effect.fn("cli.publicAccess.refuse")(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
  if (!ManagedLimits.allowsPublicAccess(policy)) {
    return yield* ManagedLimits.refusePublicAccess(policy);
  }
});

const publicUrlCommand = Command.make("public-url", {
  baseDir: baseDirFlag,
  clear: Flag.Boolean("clear").pipe(
    Flag.withDescription("Stop using a public URL."),
    Flag.withDefault(false),
  ),
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "The address outside services reach this host at, for example https://hooks.example.com. Leave it out to show the current one.",
    ),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Show or set the public URL that webhook URLs and pairing links use. It replaces a tunnel.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      if (flags.clear && Option.isSome(flags.url)) {
        return yield* new PublicAccessUsageError({ detail: "Pass a URL or --clear, not both." });
      }
      if (flags.clear) {
        yield* updateSettingsFile(settingsPath, ({ publicAccess: _previous, ...rest }) => rest);
        yield* Console.log("No public URL is set.\n");
        return;
      }
      if (Option.isNone(flags.url)) {
        const info = yield* readCliPublicAccess(flags.baseDir);
        yield* Console.log(`${info.effectiveUrl ?? "No public URL is set."}\n`);
        return;
      }
      yield* refuseIfPolicy();
      const parsed = normalizePublicUrl(flags.url.value);
      if (!parsed.ok) return yield* new PublicAccessUsageError({ detail: parsed.reason });
      yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        publicAccess: { url: parsed.url },
      }));
      yield* Console.log(
        `Webhook URLs and pairing links now use ${parsed.url}.\n${
          parsed.insecure
            ? "Warning: http:// sends pairing codes and webhook tokens unencrypted. Prefer https://.\n"
            : ""
        }`,
      );
    }),
  ),
);

const PROVIDERS = [...PublicAccessTunnelProvider.literals, "off"] as const;

const tunnelCommand = Command.make("tunnel", {
  baseDir: baseDirFlag,
  provider: Argument.Literals("provider", PROVIDERS).pipe(
    Argument.withDescription(
      "tailscale-funnel, zrok, ngrok or cloudflared: a CLI you installed and signed in to; or off. Leave it out to show the current one.",
    ),
    Argument.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("A reserved zrok share or an ngrok static domain, for a stable URL."),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withDescription(
      "The public HTTPS port for Tailscale Funnel: 443, 8443 (default) or 10000.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Start a tunnel with the server and use its URL as the public URL. The server never installs the CLI or signs in to it.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      if (Option.isNone(flags.provider)) {
        const info = yield* readCliPublicAccess(flags.baseDir);
        const rows = publicAccessRows(info).map(([label, value]) => `${label}: ${value}`);
        yield* Console.log(`${rows.join("\n")}\n`);
        return;
      }
      if (flags.provider.value === "off") {
        yield* updateSettingsFile(settingsPath, ({ publicAccess: _previous, ...rest }) => rest);
        yield* Console.log("The tunnel is off. A running server stops it.\n");
        return;
      }
      yield* refuseIfPolicy();
      const value = {
        tunnel: {
          provider: flags.provider.value,
          ...(Option.isSome(flags.name) ? { name: flags.name.value } : {}),
          ...(Option.isSome(flags.port) ? { port: flags.port.value } : {}),
        },
      } satisfies PublicAccessSettingsValue;
      const problem = validatePublicAccess(value);
      if (problem !== null) return yield* new PublicAccessUsageError({ detail: problem });
      yield* updateSettingsFile(settingsPath, (settings) => ({ ...settings, publicAccess: value }));
      yield* Console.log(
        `The server starts ${value.tunnel.provider} and uses its URL as the public URL. Check \`t3 status\`.\n${
          tunnelUrlIsStable(value.tunnel)
            ? ""
            : "Warning: this URL changes when the tunnel restarts, so webhooks registered with it stop working. Use a reserved name for a stable URL.\n"
        }`,
      );
    }),
  ),
);

export const publicAccessSubcommands = [publicUrlCommand, tunnelCommand];
