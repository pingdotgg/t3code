import type { SandboxProfileStatus, SandboxServiceStatus } from "@t3tools/contracts/sandboxService";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as BrokerSandboxes from "./BrokerSandboxes.ts";
import * as ManagedWorkspaceSlots from "./ManagedWorkspaceSlots.ts";
import type { SandboxStatusTarget } from "./SandboxStatusTarget.ts";

const Receipt = Schema.Struct({
  version: Schema.Literal(1),
  connection: Schema.Literals(["connected", "configuration-error", "unreachable", "unsupported"]),
  providers: Schema.Array(
    Schema.Struct({
      kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/)),
      live_workers: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    }),
  ).check(Schema.isMaxLength(64)),
});
const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Receipt), {
  onExcessProperty: "error",
});

export class SandboxService extends Context.Service<
  SandboxService,
  {
    readonly status: Effect.Effect<SandboxServiceStatus>;
  }
>()("t3/workspace/SandboxService") {}

const make = Effect.gen(function* () {
  const broker = yield* BrokerSandboxes.BrokerSandboxes;
  const workspaces = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
  const runner = yield* ProcessRunner.ProcessRunner;
  const probe = Effect.fn("SandboxService.probe")(function* (
    targets: ReadonlyArray<SandboxStatusTarget>,
  ) {
    const target = targets[0]!;
    const result = yield* runner
      .run({
        command: target.binary,
        args: ["--profile", target.profile, "--json", "status"],
        timeout: "5 seconds",
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 16 * 1024,
        outputMode: "truncate",
        stdin: "",
      })
      .pipe(Effect.result);
    let connection: SandboxProfileStatus["connection"] = "unreachable";
    let providers: (typeof Receipt.Type)["providers"] = [];
    if (result._tag === "Failure") {
      connection = result.failure._tag === "ProcessSpawnError" ? "unsupported" : "unreachable";
    } else if (!result.success.timedOut) {
      const output = result.success;
      const decoded =
        output.stdoutTruncated || output.stdoutInvalidUtf8
          ? Option.none()
          : decodeReceipt(output.stdout);
      if (Option.isNone(decoded)) connection = "unsupported";
      else {
        const receipt = decoded.value;
        const consistent =
          receipt.connection === "connected"
            ? output.code === 0 &&
              new Set(receipt.providers.map((provider) => provider.kind)).size ===
                receipt.providers.length
            : output.code !== null && output.code !== 0 && receipt.providers.length === 0;
        if (!consistent) connection = "unsupported";
        else {
          connection = receipt.connection;
          providers = receipt.providers;
        }
      }
    }
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    return targets.map(
      ({ profile, provider }) =>
        ({
          profile,
          provider,
          connection,
          checkedAt,
          workerHeartbeat:
            connection === "connected"
              ? providers.some((entry) => entry.kind === provider && entry.live_workers > 0)
                ? ("seen" as const)
                : ("missing" as const)
              : ("unknown" as const),
        }) satisfies SandboxProfileStatus,
    );
  });
  const status = Effect.gen(function* () {
    const [brokerResult, workspaceResult] = yield* Effect.all(
      [broker.statusSnapshot.pipe(Effect.result), workspaces.statusSnapshot.pipe(Effect.result)],
      { concurrency: 2 },
    );
    const issues: Array<SandboxServiceStatus["issues"][number]> = [];
    if (brokerResult._tag === "Failure") issues.push("broker-inventory");
    if (workspaceResult._tag === "Failure") issues.push("workspace-inventory");
    const targets = [
      ...(brokerResult._tag === "Success" ? brokerResult.success.targets : []),
      ...(workspaceResult._tag === "Success" ? workspaceResult.success.targets : []),
    ];
    const groups = new Map<string, SandboxStatusTarget[]>();
    for (const target of targets) {
      const key = `${target.binary.length}:${target.binary}${target.profile}`;
      const group = groups.get(key) ?? [];
      if (!group.some((existing) => existing.provider === target.provider)) group.push(target);
      groups.set(key, group);
    }
    if (groups.size > 4) issues.push("profile-limit");
    const profiles = (yield* Effect.forEach([...groups.values()].slice(0, 4), probe, {
      concurrency: 2,
    })).flat();
    return {
      broker: brokerResult._tag === "Success" ? brokerResult.success.broker : null,
      inventory: workspaceResult._tag === "Success" ? workspaceResult.success.inventory : null,
      profiles,
      issues,
    } satisfies SandboxServiceStatus;
  });
  return SandboxService.of({ status });
});

export const layer = Layer.effect(SandboxService, make);
