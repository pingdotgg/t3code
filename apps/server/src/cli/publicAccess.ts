/**
 * `t3 environment public-url` and `t3 environment tunnel`, and what `t3 status` and `t3 pair` read
 * about public access. They write settings.json, so they work with the server stopped; a running
 * server applies the change as the file is saved.
 */
import {
  PublicAccessSettings,
  PublicAccessTunnelProvider,
  type PublicAccessTunnelSettings,
  ServerPublicAccess,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { FUNNEL_MARKER_FILE, PUBLIC_ACCESS_STATE_FILE } from "../publicAccess/PublicAccess.ts";
import {
  FUNNEL_PORTS,
  funnelOffArgs,
  tunnelUrlIsStable,
  validatePublicAccess,
} from "../publicAccess/tunnelProviders.ts";
import { baseDirFlag } from "./config.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import {
  hasLiveServer,
  readSettingsObject,
  resolveSettingsPaths,
  updateSettingsFile,
} from "./theme.ts";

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
  readonly setting: PublicAccessSettings | undefined;
  /** What the running server last wrote; absent when no server runs. */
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
  const { settingsPath, serverRuntimeStatePath } = yield* resolveSettingsPaths(baseDir);
  const { settings } = yield* readSettingsObject(settingsPath);
  const setting = Option.getOrUndefined(decodeSetting(settings.publicAccess));
  // A server that stopped without removing its file would otherwise show a dead tunnel URL.
  const runtime = (yield* hasLiveServer(serverRuntimeStatePath))
    ? yield* fileSystem
        .readFileString(path.join(path.dirname(settingsPath), PUBLIC_ACCESS_STATE_FILE))
        .pipe(
          Effect.map((text) => Option.getOrUndefined(decodeState(text))),
          Effect.orElseSucceed(() => undefined),
        )
    : undefined;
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
      return `failed · ${state.provider}: ${state.error}`;
    case "cli-missing":
      return `${state.provider} is not installed or not on PATH`;
  }
};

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

const baseDirArgs = (baseDir: Option.Option<string>) =>
  Option.match(baseDir, { onNone: () => [], onSome: (dir) => ["--base-dir", dir] });

const readSetting = Effect.fn("cli.publicAccess.readSetting")(function* (settingsPath: string) {
  const { settings } = yield* readSettingsObject(settingsPath);
  return Option.getOrUndefined(decodeSetting(settings.publicAccess));
});

/**
 * A running server turns off the Funnel it opened when the setting changes. With none running,
 * the Funnel the last one left (it outlives the server) is turned off here, or the command named.
 */
const stopLeftoverFunnel = Effect.fn("cli.publicAccess.stopLeftoverFunnel")(function* (
  baseDir: Option.Option<string>,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const { settingsPath, serverRuntimeStatePath } = yield* resolveSettingsPaths(baseDir);
  if (yield* hasLiveServer(serverRuntimeStatePath)) return "";
  const markerPath = path.join(path.dirname(settingsPath), FUNNEL_MARKER_FILE);
  const port = Number.parseInt(
    (yield* fileSystem.readFileString(markerPath).pipe(Effect.orElseSucceed(() => ""))).trim(),
    10,
  );
  if (!Number.isInteger(port)) return "";
  const args = funnelOffArgs(port);
  const executable = (yield* HostProcess.Platform) === "win32" ? "tailscale.exe" : "tailscale";
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .spawn(
      ChildProcess.make(executable, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    )
    .pipe(
      Effect.flatMap((handle) => handle.exitCode),
      Effect.scoped,
      Effect.timeout(Duration.seconds(30)),
      Effect.orElseSucceed(() => -1),
    );
  if (Number(code) !== 0) {
    return `Turn off the Tailscale Funnel the server left on: \`tailscale ${args.join(" ")}\`.\n`;
  }
  yield* fileSystem.remove(markerPath).pipe(Effect.ignore);
  return `Turned off the Tailscale Funnel on port ${port}.\n`;
});

const unstableUrlWarning = Effect.fn("cli.publicAccess.unstableUrlWarning")(function* (
  tunnel: PublicAccessTunnelSettings,
  baseDir: Option.Option<string>,
) {
  if (tunnelUrlIsStable(tunnel)) return "";
  const lost = "so webhooks registered with it stop working";
  switch (tunnel.provider) {
    case "zrok":
      return `Warning: this URL changes every time the tunnel starts, ${lost}. For a stable URL, pass a zrok 2 name with --name (create it with \`zrok create name <name>\`; \`namespace:name\` optional).\n`;
    case "ngrok":
      return `Warning: this URL changes every time the tunnel starts, ${lost}. Claim a static domain in your ngrok dashboard and pass it with --name for a stable URL.\n`;
    case "cloudflared": {
      const { command } = yield* resolveHostCliCommand("environment public-url", [
        ...baseDirArgs(baseDir),
        "<url>",
      ]);
      return `Warning: a cloudflared quick tunnel gets a new URL every time it starts, ${lost}. For a stable URL, run a named Cloudflare tunnel yourself and set its address with \`${command}\`.\n`;
    }
    case "tailscale-funnel":
      return "";
  }
});

const publicUrlCommand = Command.make("public-url", {
  baseDir: baseDirFlag,
  clear: Flag.Boolean("clear").pipe(
    Flag.withDescription("Turn public access off: no public URL and no tunnel."),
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
        const previous = yield* readSetting(settingsPath);
        yield* updateSettingsFile(settingsPath, ({ publicAccess: _previous, ...rest }) => rest);
        const stopped =
          previous?.tunnel === undefined ? "" : yield* stopLeftoverFunnel(flags.baseDir);
        yield* Console.log(
          `Public access is off.${
            previous?.tunnel === undefined
              ? ""
              : ` A running server stops ${previous.tunnel.provider}.`
          }\n${stopped}`,
        );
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
      const previous = yield* readSetting(settingsPath);
      yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        publicAccess: { url: parsed.url },
      }));
      const stopped =
        previous?.tunnel === undefined ? "" : yield* stopLeftoverFunnel(flags.baseDir);
      yield* Console.log(
        `Webhook URLs and pairing links now use ${parsed.url}.\n${
          parsed.insecure
            ? "Warning: http:// sends pairing codes and webhook tokens unencrypted. Prefer https://.\n"
            : ""
        }${stopped}`,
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
    Flag.withDescription(
      "zrok and ngrok only, for a stable URL: a zrok 2 name (create it with `zrok create name <name>`; `namespace:name` optional) or an ngrok static domain.",
    ),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withDescription(
      `tailscale-funnel only: the public HTTPS port, ${FUNNEL_PORTS.join(" (default) or ")}.`,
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
      const provider = flags.provider.value;
      if (Option.isSome(flags.port) && provider !== "tailscale-funnel") {
        return yield* new PublicAccessUsageError({
          detail: "--port is for tailscale-funnel only.",
        });
      }
      if (Option.isSome(flags.name) && provider !== "zrok" && provider !== "ngrok") {
        return yield* new PublicAccessUsageError({ detail: "--name is for zrok and ngrok only." });
      }
      if (provider === "off") {
        const previous = yield* readSetting(settingsPath);
        if (previous?.tunnel === undefined) {
          yield* Console.log("No tunnel is set.\n");
          return;
        }
        const { tunnel: _tunnel, ...remaining } = previous;
        yield* updateSettingsFile(settingsPath, ({ publicAccess: _previous, ...rest }) =>
          remaining.url === undefined ? rest : { ...rest, publicAccess: remaining },
        );
        const stopped = yield* stopLeftoverFunnel(flags.baseDir);
        yield* Console.log(
          `The tunnel is off. A running server stops it.\n${
            remaining.url === undefined
              ? ""
              : `Webhook URLs and pairing links use ${remaining.url} again.\n`
          }${stopped}`,
        );
        return;
      }
      yield* refuseIfPolicy();
      const value = {
        tunnel: {
          provider,
          ...(Option.isSome(flags.name) ? { name: flags.name.value } : {}),
          ...(Option.isSome(flags.port) ? { port: flags.port.value } : {}),
        },
      } satisfies PublicAccessSettings;
      const problem = validatePublicAccess(value);
      if (problem !== null) return yield* new PublicAccessUsageError({ detail: problem });
      yield* updateSettingsFile(settingsPath, (settings) => ({ ...settings, publicAccess: value }));
      const { command: status } = yield* resolveHostCliCommand(
        "status",
        baseDirArgs(flags.baseDir),
      );
      yield* Console.log(
        `The server starts ${provider} and uses its URL as the public URL. Check \`${status}\`.\n${yield* unstableUrlWarning(
          value.tunnel,
          flags.baseDir,
        )}`,
      );
    }),
  ),
);

export const publicAccessSubcommands = [publicUrlCommand, tunnelCommand];
