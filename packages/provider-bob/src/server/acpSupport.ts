import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";

import type { BobSettings } from "../settings.ts";

/**
 * `--auto-approve` is passed only for an unrestricted Full access thread. An
 * explicit approval or sandbox override keeps Bob asking, so every tool prompt
 * reaches T3's policy check (the same rule as Kiro's `kiroAutopilotValue`).
 */
export function bobAutoApproves(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): boolean {
  return (
    policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
  );
}

type BobAcpRuntimeSettings = Pick<BobSettings, "binaryPath">;

/**
 * `--trust` and `--accept-license` are never passed: Bob trusts an undecided
 * workspace for the session without saving it, and asks the user to accept the
 * license through a form on the first prompt.
 */
export function bobAcpArgs(autoApprove: boolean): ReadonlyArray<string> {
  return autoApprove ? ["acp", "--auto-approve"] : ["acp"];
}

function buildBobAcpSpawnInput(
  settings: BobAcpRuntimeSettings | null | undefined,
  cwd: string,
  autoApprove: boolean,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: settings?.binaryPath || "bob",
    args: [...bobAcpArgs(autoApprove)],
    cwd,
    ...(environment === undefined ? {} : { env: environment }),
  };
}

/**
 * Approval choices a Bob permission request can honor. Bob offers "Always
 * allow" only where it can save an approval for the task; for a tool from a
 * server T3 supplied it also saves the tool in Bob's settings.
 */
export function bobApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once") ? [{ decision: "accept", label: "Allow once" } as const] : []),
    ...(has("allow_always")
      ? [{ decision: "acceptForSession", label: "Always allow" } as const]
      : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Reject" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

/**
 * T3's answer to a Bob permission request. Under `--auto-approve` Bob asks only
 * about what it holds back for the user (flagged commands, writes to its own
 * settings, paths outside the workspace), so those always reach the user.
 */
export function bobPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return bobAutoApproves(policy) ? "ask" : acpPermissionDisposition(policy, request);
}

export interface BobAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: BobAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly autoApprove: boolean;
}

export const makeBobAcpRuntime = Effect.fn("BobAcpSupport.makeBobAcpRuntime")(function* (
  input: BobAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, autoApprove, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildBobAcpSpawnInput(settings, input.cwd, autoApprove, environment),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
