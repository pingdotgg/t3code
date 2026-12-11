import {
  ORCHESTRATION_PROTOCOL_VERSION,
  PortSchema,
  TailscaleServeStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildTailscaleHttpsBaseUrl,
  probeEnvironmentDescriptor,
  readTailscaleServeStatus,
  tailscaleServeFailure,
  tailscaleServePrerequisite,
  servesTailscaleTarget,
  ServeMapping,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export const TailscaleServeRuntime = Schema.Struct({
  port: PortSchema,
  environmentId: Schema.String,
  status: TailscaleServeStatus.pipe(
    Schema.catchDecoding(() => Effect.succeedSome("failed" as const)),
  ),
  mapping: Schema.optional(ServeMapping),
});
export type TailscaleServeRuntime = typeof TailscaleServeRuntime.Type;

type Problem = Exclude<TailscaleServeStatus, "configured"> | "unreachable" | "incompatible";

export const tailscaleHttpsUnreachable =
  "This server did not answer over HTTPS. A new certificate can take a moment. Check `tailscale serve status` and make sure this host can resolve its MagicDNS name. To use Tailscale DNS, run `tailscale set --accept-dns=true`.";

function problem(status: Problem, port: number, platform: NodeJS.Platform) {
  const messages = {
    starting: "Waiting for Tailscale Serve to start.",
    incompatible:
      "This host uses a different protocol. Run `t3 pair` with the CLI version installed on the host.",
    "cli-unavailable": "Install Tailscale on this machine and sign in. Check `tailscale status`.",
    "not-logged-in": "Sign in to Tailscale on this machine.",
    "not-running": "Start Tailscale on this machine.",
    "no-dns": "Enable MagicDNS at https://login.tailscale.com/admin/dns.",
    "https-disabled": "Enable HTTPS certificates at https://login.tailscale.com/admin/dns.",
    "port-in-use": `Port ${port} already serves another app. Pick a free HTTPS port in Sharing & access or run \`t3 up --tailscale --tailscale-serve-port <port>\` for a background service.`,
    "permission-denied":
      platform === "linux"
        ? "Tailscale denied access. Run `sudo tailscale set --operator=$USER` as the service user."
        : "Tailscale denied access. Check your Tailscale permissions.",
    "unsupported-target": "Tailscale needs a local proxy target. Bind T3 Code to 127.0.0.1.",
    unreachable: tailscaleHttpsUnreachable,
    failed:
      "Could not configure Tailscale HTTPS. Check `tailscale status` and `tailscale serve status`.",
  } satisfies Record<Problem, string>;
  return { status, message: messages[status] };
}

// The first HTTPS request can start certificate issuance. Retry only while it is unreachable.
export const awaitEnvironmentDescriptor = (url: string) =>
  probeEnvironmentDescriptor(url).pipe(
    Effect.repeat({
      while: (result) => result._tag === "unreachable",
      times: 4,
      schedule: Schedule.spaced("1 second"),
    }),
  );

/** A configured Serve route can still be waiting for a certificate or point at another server. */
export const checkTailscaleServe = Effect.fn("checkTailscaleServe")(function* (
  runtime: TailscaleServeRuntime | undefined,
  waitForCertificate = false,
) {
  if (!runtime)
    return {
      status: "inactive" as const,
      message: "The running service has not reported Tailscale HTTPS. Check `t3 service status`.",
    };
  const platform = yield* HostProcess.Platform;
  const { port, status, environmentId } = runtime;
  if (status !== "configured") return problem(status, port, platform);
  const result = yield* Effect.result(readTailscaleServeStatus);
  if (result._tag === "Failure")
    return problem(tailscaleServeFailure(result.failure), port, platform);
  const node = tailscaleServePrerequisite(result.success);
  if (typeof node === "string") return problem(node, port, platform);
  const mapping = runtime.mapping;
  if (
    !mapping ||
    mapping.servePort !== port ||
    mapping.magicDnsName !== node.magicDnsName ||
    (mapping.nodeId && mapping.nodeId !== node.nodeId)
  ) {
    return problem("starting", port, platform);
  }
  const checked = yield* probeServeMapping(mapping, environmentId, waitForCertificate);
  if (checked.status !== "ready") return checked;
  const safe = yield* Effect.result(servesTailscaleTarget(mapping));
  if (safe._tag === "Failure") return problem(tailscaleServeFailure(safe.failure), port, platform);
  return safe.success ? checked : problem("port-in-use", port, platform);
});

export const probeServeMapping = Effect.fn("probeServeMapping")(function* (
  mapping: ServeMapping,
  environmentId: string,
  waitForCertificate: boolean,
) {
  const platform = yield* HostProcess.Platform;
  const port = mapping.servePort;
  const url = buildTailscaleHttpsBaseUrl(mapping);
  const probe = yield* waitForCertificate
    ? awaitEnvironmentDescriptor(url)
    : probeEnvironmentDescriptor(url);
  if (probe._tag === "unreachable") return problem("unreachable", port, platform);
  if (probe._tag !== "descriptor" || probe.descriptor.environmentId !== environmentId) {
    return problem("port-in-use", port, platform);
  }
  if ((probe.descriptor.orchestrationProtocolVersion ?? 1) !== ORCHESTRATION_PROTOCOL_VERSION) {
    return problem("incompatible", port, platform);
  }
  return { status: "ready" as const, url, environmentId };
});
export type TailscaleServeCheck = Effect.Success<ReturnType<typeof checkTailscaleServe>>;
