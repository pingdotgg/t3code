import { CodexCliError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";

/**
 * The Codex CLI needs `onFailure = "block"` on hooks; without it a crashing delete guard lets the
 * command run. The provider's 0.166.0 pin predates it, so the CLI installs its own release.
 */
export const CODEX_CLI_RELEASE: CodexInstallation.CodexReleaseAsset = {
  version: "0.175.0",
  target: "x86_64-pc-windows-msvc",
  url: "https://github.com/openai/codex/releases/download/rust-v0.175.0/codex-package-x86_64-pc-windows-msvc.tar.gz",
  sha256: "d573b2f9ccf380d05a1628b2e17c991230e7efa7064c6899c98653c019a51886",
  archiveBytes: 198048919,
};

export const resolveCodexCliReleaseAsset = (
  platform: NodeJS.Platform,
  architecture: string,
): CodexInstallation.CodexReleaseAsset | null =>
  platform === "win32" && architecture === "x64" ? CODEX_CLI_RELEASE : null;

export class CodexCliInstallation extends Context.Service<
  CodexCliInstallation,
  {
    readonly installation: CodexInstallation.CodexInstallation["Service"];
    readonly ensureInstalled: Effect.Effect<void, CodexCliError>;
  }
>()("t3/vanator/codexCli/codexCliInstallation") {}

const TERMINAL_PHASES = new Set(["succeeded", "failed", "cancelled"]);

/** The pinned CLI runtime, kept apart from the provider's so neither prunes the other. */
export const makeCodexCliInstallation = Effect.fn("makeCodexCliInstallation")(function* (
  baseDir: string,
  options?: {
    readonly validate?: CodexInstallation.CodexInstallationOptions["validate"];
  },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const releaseAsset = resolveCodexCliReleaseAsset(platform, architecture);
  const installation = yield* CodexInstallation.makeCodexInstallation({
    baseDir: path.join(baseDir, "vanator", "codex-cli"),
    releaseAsset,
    pinnedOnly: true,
    ...(options?.validate === undefined ? {} : { validate: options.validate }),
  });

  /** Downloads and verifies the release the first time it is needed. */
  const ensureInstalled = Effect.gen(function* () {
    if (releaseAsset === null) {
      return yield* new CodexCliError({
        reason: "provider_unavailable",
        detail: `The Codex CLI is unsupported on ${platform}-${architecture}; only 64-bit Windows (win32-x64) is supported.`,
      });
    }
    const failed = (detail: string, cause?: unknown) =>
      new CodexCliError({ reason: "provider_unavailable", detail, cause });
    const installed = yield* installation.resolve().pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (installed) return;
    const started = yield* installation.start.pipe(
      Effect.mapError((cause) => failed(cause.detail, cause)),
    );
    if (!TERMINAL_PHASES.has(started.phase)) {
      yield* installation.changes.pipe(
        Stream.filter(
          (state) =>
            (started.operationId === null || state.operationId === started.operationId) &&
            TERMINAL_PHASES.has(state.phase),
        ),
        Stream.runHead,
      );
    }
    yield* installation
      .resolve()
      .pipe(Effect.mapError((cause) => failed("Could not install the Codex CLI.", cause)));
  });

  return CodexCliInstallation.of({ installation, ensureInstalled });
});

export const layer = Layer.effect(
  CodexCliInstallation,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* makeCodexCliInstallation(config.baseDir);
  }),
);
