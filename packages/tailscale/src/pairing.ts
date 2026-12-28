import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TailscalePairingRepair,
  TailscalePairingReport,
  TailscalePairingTarget,
} from "@t3tools/contracts/ipc";
import { runSshCommand } from "@t3tools/ssh/command";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  isTailscaleIpv4Address,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatusJson,
} from "./tailscale.ts";

type Target = typeof TailscalePairingTarget.Type;
type Repair = typeof TailscalePairingRepair.Type;
type Report = typeof TailscalePairingReport.Type;

const personal = Schema.Struct({
  ID: Schema.NonEmptyString,
  UserID: Schema.Int.check(Schema.isGreaterThan(0)),
  Tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  Expired: Schema.optional(Schema.Literal(false)),
});
const status = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.Literal("Running"),
      Self: personal,
      Peer: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);
const online = Schema.is(
  Schema.Struct({
    ...personal.fields,
    DNSName: Schema.String,
    Online: Schema.Literal(true),
    InNetworkMap: Schema.optional(Schema.Literal(true)),
    TailscaleIPs: Schema.Array(Schema.String),
  }),
);

const validHost = Schema.is(TailscalePairingTarget.fields.host);
const validTarget = Schema.is(TailscalePairingTarget);
const validRepair = Schema.is(TailscalePairingRepair);
function personalPeers(raw: string) {
  const current = Option.getOrNull(status(raw));
  if (!current || current.Self.Tags?.length) return [];
  return Object.values(current.Peer)
    .filter(online)
    .flatMap((peer) => {
      const host = peer.DNSName.toLowerCase().replace(/\.$/u, "");
      if (
        peer.Tags?.length ||
        peer.ID === current.Self.ID ||
        peer.UserID !== current.Self.UserID ||
        !validHost(host)
      )
        return [];
      return [{ host, addresses: peer.TailscaleIPs.filter(isTailscaleIpv4Address) }];
    });
}

export function pairingPeerAddress(raw: string, host: string) {
  const peers = personalPeers(raw).filter((peer) => peer.host === host);
  return peers.length === 1 ? (peers[0]?.addresses[0] ?? null) : null;
}

/** Only upgrade AK Code's advertised default port. The shared IP range alone is never trusted. */
function advertisedTailnetIp(url: string) {
  const parsed = URL.parse(url);
  return parsed?.protocol === "http:" &&
    parsed.port === "3773" &&
    !parsed.username &&
    !parsed.password &&
    isTailscaleIpv4Address(parsed.hostname)
    ? parsed.hostname
    : null;
}

export const resolvePeerHttps = Effect.fn("tailscale.resolvePeerHttps")(function* (
  urls: readonly string[],
  readStatus: Effect.Effect<string | null>,
) {
  const addresses = urls.map(advertisedTailnetIp);
  if (!addresses.some(Boolean)) return urls;
  const raw = yield* readStatus;
  if (!raw) return urls;
  const peers = personalPeers(raw);
  return urls.map((url, index) => {
    const address = addresses[index];
    if (!address) return url;
    const matches = peers.filter((peer) => peer.addresses.includes(address));
    return matches.length === 1 && matches[0] ? "https://" + matches[0].host : url;
  });
});

const checkResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ready: Schema.Boolean,
      reason: Schema.String,
      environmentId: Schema.optional(EnvironmentId),
      host: Schema.optional(Schema.String),
      willConfigureServe: Schema.optional(Schema.Boolean),
    }),
  ),
);
const windowResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      remaining: Schema.Int,
      host: Schema.optional(Schema.String),
    }),
  ),
);
const blockedReason = Schema.is(
  Schema.Literals([
    "other-environment",
    "port-in-use",
    "policy-blocked",
    "server-not-running",
    "https-disabled",
    "tailscale-off",
  ]),
);

export class PairingService extends Context.Service<
  PairingService,
  {
    readonly check: (input: Target) => Effect.Effect<Report>;
    readonly repair: <E>(
      input: Repair,
      authorize: Effect.Effect<void, E>,
    ) => Effect.Effect<Report, E>;
  }
>()("@t3tools/tailscale/pairing/PairingService") {}

const make = Effect.gen(function* () {
  const services = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
  >();
  const operate = Effect.fn("tailscale.pairing.operate")(function* <E>(
    input: Target | Repair,
    authorize: Effect.Effect<void, E>,
  ): Effect.fn.Return<Report, E> {
    const repair = "expectedEnvironmentId" in input;
    if (!(repair ? validRepair(input) : validTarget(input))) return { status: "peer-unavailable" };
    const peer = readTailscaleStatusJson.pipe(
      Effect.map((raw) => pairingPeerAddress(raw, input.host)),
      Effect.orElseSucceed(() => null),
      Effect.provide(services),
    );
    const ip = yield* peer;
    if (!ip) return { status: "peer-unavailable" };
    const baseUrl = "https://" + input.host;
    const ssh = (args: readonly string[]) =>
      runSshCommand(
        { alias: ip, hostname: ip, username: input.sshUser, port: null },
        {
          preHostArgs: ["-F", "none", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no"],
          remoteCommandArgs: ["akcode", "pair", ...args, "--json"],
          timeoutMs: args.includes("--repair-for") ? 95_000 : 20_000,
        },
      ).pipe(
        Effect.provide(services),
        Effect.map(({ stdout }) => stdout),
        Effect.catch((e) =>
          Effect.succeed(
            e._tag === "SshCommandError" && e.stderr.includes("not its operator")
              ? "operator-required"
              : null,
          ),
        ),
      );
    const checked = yield* ssh(["--tailscale", "--check"]);
    if (checked === null) return { status: "ssh-failed" };
    const info = Option.getOrNull(checkResult(checked));
    if (!info) return { status: "update-required" };
    if (!info.ready) return { status: blockedReason(info.reason) ? info.reason : "repair-failed" };
    if (!info.environmentId || !info.host) return { status: "update-required" };
    const environmentId = info.environmentId;
    if (
      new URL(baseUrl).origin !== info.host ||
      (repair && input.expectedEnvironmentId !== environmentId)
    )
      return { status: "other-environment" };
    const probe = probeTailscaleHttpsEndpoint({
      baseUrl,
      environmentId,
      timeout: "8 seconds",
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provide(services),
    );
    const observed = yield* probe;
    if (observed === "other-https") return { status: "other-environment" };
    const state = Option.getOrNull(windowResult(yield* ssh(["--auto-pair-status"])));
    if (!state) return { status: "ssh-failed" };
    const remaining = state.remaining;
    const current =
      observed === "matched"
        ? "verified"
        : info.willConfigureServe
          ? "https-missing"
          : "unreachable";
    if (!repair) return { status: current, environmentId, remaining };
    if (input.openPairing && remaining > 0)
      return {
        status: state.host === baseUrl && observed === "matched" ? "verified" : "pairing-active",
        environmentId,
        remaining,
      };
    if (!input.openPairing && observed === "matched")
      return { status: "verified", environmentId, remaining };
    if (input.openPairing) {
      const eligible = Option.getOrNull(
        checkResult(yield* ssh(["--tailscale", "--check", "--auto-pair", "1"])),
      );
      if (!eligible?.ready || eligible.environmentId !== environmentId || eligible.host !== baseUrl)
        return { status: "loopback-required" };
    }
    if ((yield* peer) !== ip) return { status: "peer-unavailable" };
    yield* authorize;
    // Only a schema-checked identifier may enter the remote command. No pairing URLs or tokens are returned.
    const changed = yield* ssh([
      "--tailscale",
      "--repair-for",
      input.expectedEnvironmentId,
      ...(input.openPairing ? ["--auto-pair", "1"] : []),
    ]);
    if (changed === "operator-required") return { status: "operator-required" };
    if (!changed) return { status: "repair-failed" };
    const opened = input.openPairing ? Option.getOrNull(windowResult(changed)) : null;
    if (input.openPairing && (opened?.host !== baseUrl || opened.remaining !== 1))
      return { status: "repair-failed" };
    const after = yield* probe;
    return {
      status:
        after === "matched"
          ? "verified"
          : after === "other-https"
            ? "other-environment"
            : "unreachable",
      environmentId,
      remaining: opened?.remaining ?? remaining,
    };
  });
  return PairingService.of({
    check: Effect.fn("PairingService.check")(({ host, sshUser }: Target) =>
      operate({ host, sshUser }, Effect.void),
    ),
    repair: operate,
  });
});
export const pairingLayer = Layer.effect(PairingService, make);
