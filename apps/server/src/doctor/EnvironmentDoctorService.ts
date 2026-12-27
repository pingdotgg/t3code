// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import {
  DoctorFixError,
  type DoctorApplyFixInput,
  type DoctorCheckCategory,
  type DoctorCheckResult,
  type DoctorCheckStatus,
  type DoctorFixAction,
  type DoctorReport,
  type DoctorRunInput,
} from "@t3tools/contracts/environmentDoctor";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

export class EnvironmentDoctorService extends Context.Service<
  EnvironmentDoctorService,
  {
    readonly run: (input: DoctorRunInput) => Effect.Effect<DoctorReport>;
    readonly applyFix: (input: DoctorApplyFixInput) => Effect.Effect<void, DoctorFixError>;
  }
>()("t3/doctor/EnvironmentDoctorService") {}

const settings: DoctorFixAction = {
  kind: "open-settings",
  id: "providers",
  label: "Open Provider Settings",
  command: "",
  description: "Configure the provider on this environment.",
  requiresConfirmation: false,
};
const copy = (command: string): DoctorFixAction => ({
  kind: "copy-command",
  id: "copy",
  label: "Copy command",
  command,
  description: "Run this command in a terminal on this environment.",
  requiresConfirmation: false,
});
const startAdb: DoctorFixAction = {
  kind: "run-command",
  id: "start-server",
  label: "Start ADB",
  command: "adb start-server",
  description: "Start the Android Debug Bridge on this environment.",
  requiresConfirmation: true,
};
const agents = [
  {
    driver: "claudeAgent",
    title: "Claude Code",
    binary: "claude",
    login: "claude auth login",
    auth: ["auth", "status"],
  },
  {
    driver: "codex",
    title: "Codex",
    binary: "codex",
    login: "codex login",
    auth: ["login", "status"],
  },
  { driver: "opencode", title: "OpenCode", binary: "opencode", login: "opencode auth login" },
  {
    driver: "cursor",
    title: "Cursor",
    binary: "cursor-agent",
    fallback: "agent",
    login: "cursor-agent login",
  },
  { driver: "antigravity", title: "Antigravity", binary: "antigravity", fallback: "agy" },
  { driver: "githubCopilot", title: "GitHub Copilot", binary: "copilot", fallback: "gh" },
  { driver: "grok", title: "Grok", binary: "grok" },
  {
    driver: "kiro",
    title: "Kiro",
    binary: "kiro-cli",
    auth: ["whoami", "--format", "json"],
    login: "kiro-cli login",
  },
  { driver: "muse", title: "Muse Code", binary: "muse" },
  { driver: "fx", title: "fx", binary: "fx" },
  { driver: "pi", title: "Pi", binary: "pi" },
];
const decodeTailscale = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.String,
      CurrentTailnet: Schema.optional(
        Schema.NullOr(Schema.Struct({ MagicDNSEnabled: Schema.Boolean })),
      ),
      CertDomains: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    }),
  ),
);
const result = (
  status: DoctorCheckStatus,
  summary: string,
  detail: string,
  version: string | null = null,
  fixActions: readonly DoctorFixAction[] = [],
) => ({ status, summary, detail, version, fixActions });
const skipped = (reason: string) => result("skipped", "Not applicable", reason);
const unavailable = (name: string) =>
  result("warning", "Not detected", `Install ${name} and make sure it is on the server's PATH.`);
const versionOf = (text: string) =>
  text.match(/\b[vV]?(\d{1,5}(?:\.\d{1,6}){1,3})\b/u)?.[1] ?? null;

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const net = yield* Net.NetService;
  const config = yield* ServerConfig.ServerConfig;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const env = yield* HostProcess.Environment;

  const probe = Effect.fn("EnvironmentDoctorService.probe")(function* (
    command: string,
    args: readonly string[] = ["--version"],
  ) {
    return yield* runner
      .run({
        command,
        args,
        cwd: config.cwd,
        timeout: 2800,
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
        env: {
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          GIT_TERMINAL_PROMPT: "0",
          COREPACK_ENABLE_NETWORK: "0",
        },
      })
      .pipe(Effect.catchTags({ ProcessSpawnError: () => Effect.succeed(null) }));
  });
  const version = Effect.fn("EnvironmentDoctorService.version")(function* (
    command: string,
    args?: readonly string[],
  ) {
    const output = yield* probe(command, args);
    return output?.code === 0
      ? { version: versionOf(output.stdout) || versionOf(output.stderr) }
      : null;
  });
  const forge = Effect.fn("EnvironmentDoctorService.forge")(function* (cli: "gh" | "glab") {
    const installed = yield* version(cli);
    if (!installed) return cli === "gh" ? unavailable(cli) : skipped("GitLab CLI is optional.");
    const auth = yield* probe(cli, ["auth", "status"]);
    return auth?.code === 0
      ? result("ok", "Signed in", "The CLI reports a valid session.", installed.version)
      : result(
          "warning",
          "Sign-in check failed",
          "Check your account and network connection.",
          installed.version,
          [copy(cli + " auth login")],
        );
  });

  const run = Effect.fn("EnvironmentDoctorService.run")(function* (input: DoctorRunInput) {
    const include = (category: DoctorCheckCategory) =>
      !input.categories?.length || input.categories.includes(category);
    const checks: Effect.Effect<DoctorCheckResult>[] = [];
    function check<E>(
      category: DoctorCheckCategory,
      id: string,
      title: string,
      diagnose: Effect.Effect<ReturnType<typeof result>, E>,
    ) {
      if (!include(category)) return;
      checks.push(
        diagnose.pipe(
          Effect.timeout(3000),
          Effect.orElseSucceed(() =>
            result("warning", "Check incomplete", "The check failed or timed out. Try again."),
          ),
          Effect.map((fields) => ({ category, id, title, ...fields })),
        ),
      );
    }
    if (include("agents")) {
      const providers: readonly ServerProvider[] = Option.isSome(registry)
        ? yield* registry.value.getProviders.pipe(
            Effect.timeout(2500),
            Effect.orElseSucceed(() => []),
          )
        : [];
      const configured = providers.filter((p) => p.enabled);
      for (const provider of configured) {
        const known = agents.find((a) => a.driver === provider.driver);
        const title = provider.displayName ?? known?.title ?? provider.driver;
        const auth = provider.auth.status;
        const ready =
          provider.installed && provider.status === "ready" && auth !== "unauthenticated";
        const actions: DoctorFixAction[] = ready ? [] : [settings];
        if (
          auth === "unauthenticated" &&
          known?.login &&
          provider.instanceId === defaultInstanceIdForDriver(provider.driver)
        )
          actions.push(copy(known.login));
        check(
          "agents",
          "provider-" + provider.instanceId,
          title,
          Effect.succeed(
            result(
              ready ? "ok" : provider.status === "error" ? "error" : "warning",
              !provider.installed
                ? "Not installed"
                : auth === "unauthenticated"
                  ? "Sign-in required"
                  : !ready
                    ? "Check provider settings"
                    : auth === "authenticated"
                      ? "Signed in"
                      : "Installed",
              auth === "unknown"
                ? "The provider registry could not verify sign-in."
                : "Based on the latest provider status for this environment.",
              versionOf(provider.version ?? ""),
              actions,
            ),
          ),
        );
      }
      for (const agent of agents) {
        if (configured.some((p) => p.driver === agent.driver)) continue;
        check(
          "agents",
          agent.driver,
          agent.title,
          Effect.gen(function* () {
            let installed = yield* version(agent.binary);
            if (!installed && agent.fallback)
              installed = yield* version(
                agent.fallback,
                agent.fallback === "gh" ? ["copilot", "--version"] : ["--version"],
              );
            if (!installed)
              return result(
                "skipped",
                "Not detected",
                "Set up this optional agent in Providers.",
                null,
                [settings],
              );
            if (!agent.auth)
              return result(
                "ok",
                "Installed",
                "Configure the provider to check sign-in.",
                installed.version,
                [settings],
              );
            const auth = yield* probe(agent.binary, agent.auth);
            return auth?.code === 0
              ? result("ok", "Signed in", "The CLI reports a valid session.", installed.version)
              : result(
                  "warning",
                  "Sign-in required",
                  "Sign in on the host or configure the provider.",
                  installed.version,
                  [copy(agent.login), settings],
                );
          }),
        );
      }
    }
    check(
      "vcs",
      "git",
      "Git",
      Effect.gen(function* () {
        const installed = yield* version("git");
        if (!installed)
          return result("error", "Git unavailable", "Install Git and add it to PATH.");
        const missing = yield* Effect.filter(
          ["user.name", "user.email"],
          (key) =>
            probe("git", ["config", "--get", key]).pipe(
              Effect.map((output) => output?.code !== 0 || !output.stdout.trim()),
            ),
          { concurrency: 2 },
        );
        return missing.length
          ? result(
              "warning",
              "Commit identity incomplete",
              "Set " + missing.join(" and ") + " in your Git configuration.",
              installed.version,
            )
          : result(
              "ok",
              "Commit identity configured",
              "Both user.name and user.email are set.",
              installed.version,
            );
      }),
    );
    check("vcs", "gh", "GitHub CLI", forge("gh"));
    check("vcs", "glab", "GitLab CLI", forge("glab"));
    check(
      "network",
      "tailscale",
      "Tailscale",
      Effect.gen(function* () {
        const installed = yield* version("tailscale", ["version"]);
        if (!installed) return skipped("Install Tailscale for private remote access.");
        const status = yield* probe("tailscale", ["status", "--json", "--peers=false"]);
        const state = Option.getOrUndefined(decodeTailscale(status?.stdout));
        if (!state)
          return result(
            "warning",
            "Daemon unavailable",
            "Check that tailscaled is running.",
            installed.version,
          );
        if (state.BackendState !== "Running")
          return result(
            "warning",
            state.BackendState === "NeedsLogin" ? "Sign-in required" : "Disconnected",
            "Start Tailscale and sign in on the host.",
            installed.version,
            [copy("tailscale up")],
          );
        const dns = state.CurrentTailnet?.MagicDNSEnabled;
        const https = Boolean(state.CertDomains?.length);
        return result(
          dns && https ? "ok" : "warning",
          "Connected",
          `MagicDNS ${dns ? "enabled" : "unavailable"} · HTTPS certificates ${https ? "available" : "unavailable"}`,
          installed.version,
        );
      }),
    );
    check(
      "network",
      "server",
      "Local server",
      Effect.gen(function* () {
        const host =
          config.host === "::"
            ? "::1"
            : !config.host || config.host === "0.0.0.0"
              ? "127.0.0.1"
              : config.host;
        return (yield* net.hasListenerOnHost(config.port, host))
          ? result("ok", "Reachable", "The configured server port accepts connections.")
          : result("warning", "No listener", "Start the server or verify its configured port.");
      }),
    );
    check(
      "mobile",
      "android",
      "Android SDK",
      Effect.gen(function* () {
        const home = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
        const sdk = home ? yield* fs.stat(home).pipe(Effect.option) : Option.none();
        return Option.isSome(sdk) && sdk.value.type === "Directory"
          ? result("ok", "SDK directory found", "Android SDK location is configured.")
          : result("warning", "SDK path missing", "Set ANDROID_HOME to the Android SDK directory.");
      }),
    );
    check(
      "mobile",
      "adb",
      "Android Debug Bridge",
      Effect.gen(function* () {
        const adb = yield* version("adb", ["version"]);
        if (!adb) return unavailable("Android SDK Platform Tools");
        if (env.ADB_SERVER_SOCKET || env.ANDROID_ADB_SERVER_PORT)
          return result(
            "ok",
            "Installed",
            "Custom ADB endpoint. Server state was not checked.",
            adb.version,
          );
        // Listing devices starts ADB. Check the local listener without changing daemon state.
        return (yield* net.hasListenerOnHost(5037, "127.0.0.1"))
          ? result("ok", "Listening", "The default ADB port accepts connections.", adb.version)
          : result(
              "warning",
              "Server stopped",
              "Start ADB to connect to Android devices.",
              adb.version,
              [startAdb],
            );
      }),
    );
    check(
      "mobile",
      "jdk",
      "Java Development Kit",
      Effect.gen(function* () {
        const java = yield* version("java", ["-version"]);
        const javac = yield* version("javac", ["-version"]);
        return java && javac
          ? result(
              "ok",
              "Java and javac available",
              "The runtime and Java compiler are on PATH.",
              javac.version,
            )
          : unavailable("a JDK");
      }),
    );
    check(
      "mobile",
      "xcode",
      "Xcode & Simulator",
      Effect.gen(function* () {
        if (platform !== "darwin") return skipped("Requires macOS.");
        const xcode = yield* version("xcodebuild", ["-version"]);
        if (!xcode) return unavailable("Xcode");
        const sims = yield* probe("xcrun", ["simctl", "list", "runtimes"]);
        return sims?.code === 0
          ? result("ok", "Simulator tools available", "xcrun simctl responded.", xcode.version)
          : result(
              "warning",
              "Simulator unavailable",
              "Install simulator components in Xcode.",
              xcode.version,
            );
      }),
    );
    check(
      "runtime",
      "node",
      "Node.js",
      Effect.succeed(
        result("ok", "Running", "Runtime hosting Environment Doctor.", process.versions.node),
      ),
    );
    check(
      "runtime",
      "pnpm",
      "pnpm",
      Effect.gen(function* () {
        const installed = yield* version("pnpm");
        return installed
          ? result("ok", "Installed", "pnpm is available on PATH.", installed.version)
          : unavailable("pnpm");
      }),
    );
    check(
      "runtime",
      "worktree",
      "Git worktrees",
      Effect.gen(function* () {
        const tree = yield* probe("git", ["worktree", "list", "--porcelain"]);
        if (tree?.code !== 0)
          return skipped("The server working directory is not an accessible Git repository.");
        return /^prunable(?: |$)/mu.test(tree.stdout)
          ? result("warning", "Stale entries", "Review stale worktrees before pruning.", null, [
              copy("git worktree prune --dry-run"),
            ])
          : result(
              "ok",
              "No stale entries",
              "Git can enumerate worktrees in the server working directory.",
            );
      }),
    );
    check(
      "runtime",
      "sqlite",
      "SQLite database",
      Effect.gen(function* () {
        const header = yield* fs.open(config.dbPath, { flag: "r" }).pipe(
          Effect.flatMap((file) => file.readAlloc(16)),
          Effect.scoped,
          Effect.orElseSucceed(() => Option.none()),
        );
        return Option.isSome(header) &&
          new TextDecoder().decode(header.value) === "SQLite format 3\0"
          ? result("ok", "Readable", "The database has a valid SQLite header.")
          : result(
              "error",
              "Database unreadable",
              "Check the data directory, file header and read permissions.",
            );
      }),
    );
    check(
      "runtime",
      "pacman",
      "AK Code repository",
      Effect.gen(function* () {
        if (platform !== "linux" || !(yield* fs.exists("/etc/arch-release")))
          return skipped("Requires Arch Linux.");
        const repos = yield* probe("pacman-conf", ["--repo-list"]);
        return repos?.code === 0 && /^akcode$/mu.test(repos.stdout)
          ? result("ok", "Repository enabled", "pacman lists the akcode repository.")
          : result(
              "warning",
              "Repository not detected",
              "Check the [akcode] section of pacman.conf.",
            );
      }),
    );
    const rows = yield* Effect.all(checks, { concurrency: 6 });
    const summary = { ok: 0, warning: 0, error: 0, skipped: 0 };
    for (const row of rows) summary[row.status]++;
    return {
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      platform,
      arch,
      summary,
      checks: rows,
    };
  });
  const applyFix = Effect.fn("EnvironmentDoctorService.applyFix")(function* (
    input: DoctorApplyFixInput,
  ) {
    if (
      input.checkId !== "adb" ||
      input.fixId !== startAdb.id ||
      env.ADB_SERVER_SOCKET ||
      env.ANDROID_ADB_SERVER_PORT
    )
      return yield* new DoctorFixError({ reason: "unsupported" });
    const output = yield* runner
      .run({
        command: "adb",
        args: ["start-server"],
        timeout: 3000,
        maxOutputBytes: 4096,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(output) || output.value.code !== 0)
      return yield* new DoctorFixError({ reason: "failed" });
  });
  return EnvironmentDoctorService.of({ run, applyFix });
});
export const layer = Layer.effect(EnvironmentDoctorService, make).pipe(Layer.provide(Net.layer));
