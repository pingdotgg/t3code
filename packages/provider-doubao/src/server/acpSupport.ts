// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts";
import type { DoubaoSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

/**
 * Doubao's CLI speaks ACP v1 only through `acp serve`; a bare `doubao` starts the
 * interactive TUI, so the subcommand is part of the launch, never user input.
 */
const DOUBAO_ACP_ARGS = ["acp", "serve"] as const;

/** Doubao's session mode ids, as advertised by `session/new`. */
const DOUBAO_DEFAULT_MODE_ID = "default";
const DOUBAO_PLAN_MODE_ID = "plan";
const DOUBAO_BYPASS_MODE_ID = "bypass_permissions";

/** Doubao's reasoning effort session option (advertised only when the model supports it). */
export const DOUBAO_EFFORT_CONFIG_ID = "effort";

/**
 * Map T3 runtime modes to Doubao's ACP modes (`default`, `plan`, `bypass_permissions`).
 * `auto-accept-edits` stays on `default` so T3's client policy gates non-edit tools.
 */
export function doubaoModeValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: string;
}): string {
  if (policy.interactionMode === "plan") return DOUBAO_PLAN_MODE_ID;
  return policy.runtimeMode === "full-access" && policy.interactionMode !== "plan"
    ? DOUBAO_BYPASS_MODE_ID
    : DOUBAO_DEFAULT_MODE_ID;
}

/**
 * Doubao's modes are permission levels, so a mode the user picked in the
 * composer must be placed within the thread's runtime mode before it applies.
 */
export function doubaoRuntimeModeForSessionMode(modeId: string): RuntimeMode {
  return modeId === DOUBAO_BYPASS_MODE_ID ? "full-access" : "approval-required";
}

type DoubaoAcpRuntimeSettings = Pick<DoubaoSettings, "binaryPath">;

export interface DoubaoBinaryResolution {
  readonly command: string;
  readonly directNative: boolean;
}

function defaultIsFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve Doubao's native runtime binary directly when using the default npm
 * shim (`doubao` or `*.cmd`/`*.bat`), avoiding interactive update prompts and
 * shell-less `.cmd` launch failures on Windows.
 */
export function resolveDoubaoNativeBinaryPath(input: {
  readonly configuredBinaryPath?: string | null | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly isFileSync?: (filePath: string) => boolean;
}): DoubaoBinaryResolution {
  const configured = input.configuredBinaryPath?.trim() ?? "";
  const isShimOrDefault =
    configured.length === 0 ||
    configured.toLowerCase() === "doubao" ||
    /\.(cmd|bat)$/iu.test(configured);

  if (!isShimOrDefault) {
    return { command: configured, directNative: false };
  }

  let nativeCandidate: string | undefined;
  if (input.platform === "win32") {
    const localAppData = input.env.LOCALAPPDATA?.trim();
    if (localAppData && NodePath.win32.isAbsolute(localAppData)) {
      nativeCandidate = NodePath.win32.join(
        localAppData,
        "doubao_cli",
        "app",
        "current",
        "doubao.exe",
      );
    }
  } else if (input.platform === "darwin") {
    if (NodePath.posix.isAbsolute(input.homeDir)) {
      nativeCandidate = NodePath.posix.join(
        input.homeDir,
        "Library",
        "Application Support",
        "doubao_cli",
        "app",
        "current",
        "doubao",
      );
    }
  } else {
    const xdgDataHome = input.env.XDG_DATA_HOME?.trim();
    const baseDir =
      xdgDataHome && NodePath.posix.isAbsolute(xdgDataHome)
        ? xdgDataHome
        : NodePath.posix.isAbsolute(input.homeDir)
          ? NodePath.posix.join(input.homeDir, ".local", "share")
          : undefined;
    if (baseDir) {
      nativeCandidate = NodePath.posix.join(baseDir, "doubao_cli", "app", "current", "doubao");
    }
  }

  const checkFile = input.isFileSync ?? defaultIsFileSync;
  if (nativeCandidate && checkFile(nativeCandidate)) {
    return { command: nativeCandidate, directNative: true };
  }

  return { command: configured || "doubao", directNative: false };
}

export function buildDoubaoAcpSpawnInput(
  settings: DoubaoAcpRuntimeSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  resolution?: DoubaoBinaryResolution,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: resolution?.command ?? (settings?.binaryPath || "doubao"),
    args: [...DOUBAO_ACP_ARGS],
    cwd,
    ...(resolution?.directNative ? { shell: false } : {}),
    ...(environment === undefined ? {} : { env: environment }),
  };
}

/**
 * Approval choices a Doubao permission request can honor. Doubao advertises
 * `allow_once` / `reject_once` only, so a session-wide grant is offered only
 * when Doubao itself offers one.
 */
export function doubaoApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once")
      ? [{ decision: "accept", label: "Allow once" } as const]
      : has("allow_always")
        ? [{ decision: "acceptForSession", label: "Always allow" } as const]
        : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

/**
 * T3's answer to a Doubao permission request. A policy approval may only use
 * Doubao's `allow_once`; an `allow_always` would persist a grant that outlives
 * the thread, so it is skipped when a one-time choice is absent.
 */
export function doubaoPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition === "allow" && !offersOnce ? "ask" : disposition;
}

export interface DoubaoAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: DoubaoAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeDoubaoAcpRuntime = Effect.fn("DoubaoAcpSupport.makeDoubaoAcpRuntime")(function* (
  input: DoubaoAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, ...runtimeOptions } = input;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const resolvedBinary = resolveDoubaoNativeBinaryPath({
    configuredBinaryPath: settings?.binaryPath,
    platform,
    env: environment ?? hostEnvironment,
    homeDir,
  });
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildDoubaoAcpSpawnInput(settings, input.cwd, environment, resolvedBinary),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
