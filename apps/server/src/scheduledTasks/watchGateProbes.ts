// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as NodeDnsPromises from "node:dns/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pin the resolved public address in TLS lookup without following redirects or proxies.
import * as NodeHttps from "node:https";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type { WatchGate } from "@t3tools/contracts/scheduledTask";
import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import { parseGateTarget, type WatchGateObservation } from "./watchGate.ts";

const MAX_BYTES = 2 * 1024 * 1024;

async function fetchPublicUrl(url: URL, signal: AbortSignal) {
  const addresses = await NodeDnsPromises.lookup(url.hostname.replace(/^\[|\]$/g, ""), {
    all: true,
  });
  if (!addresses.length || addresses.some(({ address }) => !isPublicFaviconHost(address)))
    throw new Error("Non-public address");
  signal.throwIfAborted();
  // Pin the checked address for the connection. HTTPS requests do not follow redirects.
  const address = addresses[0]!;
  return new Promise<{ status: number; body: Uint8Array }>((resolve, reject) => {
    NodeHttps.get(
      url,
      {
        signal,
        agent: false,
        family: address.family,
        lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) response.destroy(new Error("Response too large"));
          else chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }),
        );
      },
    ).on("error", reject);
  });
}

interface Probes {
  readonly git: (args: ReadonlyArray<string>) => Effect.Effect<string, Error | string>;
  readonly pullRequest: (
    repository: string,
    number: number,
  ) => Effect.Effect<
    Pick<PullRequestDetail, "state" | "isDraft" | "mergeability" | "checks">,
    Error | string
  >;
  readonly fetchUrl?: typeof fetchPublicUrl;
}

const serializeChecks = (checks: ReadonlyArray<readonly [string, string]>) =>
  JSON.stringify(checks);
const fail = (error: string): WatchGateObservation => ({ ok: false, error });
export const probeWatchGate = Effect.fn("ScheduledTaskService.probeWatchGate")(
  function* (gate: WatchGate, probes: Probes) {
    const target = parseGateTarget(gate);
    if (!target) return fail("Invalid watch target.");
    if (target.kind === "pr-checks") {
      const pr = yield* probes.pullRequest(target.repository, target.number);
      const checks = pr.checks
        .map((check) => [check.name, check.status] as const)
        .sort(([a, s], [b, t]) => a.localeCompare(b) || s.localeCompare(t));
      const digest = yield* Digest.Digest;
      const hash = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(serializeChecks(checks)),
      );
      const status = [...new Set(checks.map(([, value]) => value))].sort().join(",") || "none";
      return {
        ok: true as const,
        value: [
          pr.isDraft && pr.state === "open" ? "draft" : pr.state,
          pr.mergeability,
          status,
          hash.slice(0, 16),
        ].join(" "),
      };
    }
    if (target.kind === "url") {
      const { status, body } = yield* Effect.tryPromise({
        try: (signal) => (probes.fetchUrl ?? fetchPublicUrl)(target.url, signal),
        catch: () => "HTTPS probe failed",
      });
      const digest = yield* Digest.Digest;
      return {
        ok: true as const,
        value: status + " " + (yield* digest.digestHex(Digest.sha256, body)),
      };
    }
    const ref = "refs/heads/" + target.branch;
    let sha: string | undefined;
    if (target.remote) {
      const remotes = yield* probes.git(["remote"]);
      if (!remotes.trim().split(/\r?\n/).includes(target.remote))
        return fail("Unknown Git remote.");
      const output = yield* probes.git(["ls-remote", "--heads", target.remote, ref]);
      sha = output
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .find((fields) => fields[1] === ref)?.[0];
    } else {
      sha = (yield* probes.git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"])).trim();
    }
    return sha && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)
      ? { ok: true as const, value: sha }
      : fail("Branch unavailable.");
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("30 seconds"),
      Effect.orElseSucceed(() => fail("Could not read watch target.")),
    ),
);
