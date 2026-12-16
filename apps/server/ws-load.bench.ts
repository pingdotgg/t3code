/// <reference types="node" />
// oxlint-disable -- benchmark driver, not product code
import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Socket } from "effect/socket";
import { RpcClient, RpcSerialization } from "effect/rpc";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  WsRpcGroup,
} from "@t3tools/contracts";
import { KEYBINDINGS_DEFAULTS_DIGEST } from "@t3tools/shared/keybindings";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
const origin = args.get("--origin") ?? "http://127.0.0.1:3987";
const pairingToken = args.get("--pairing-token") ?? "";
const workers = Number(args.get("--workers") ?? "8");
const durationMs = Number(args.get("--duration-ms") ?? "6000");
const scenarios = (args.get("--scenario") ?? "probe")
  .split(",")
  .map((part) => part.trim())
  .filter(Boolean);
const cwd = args.get("--cwd") ?? "/tmp";
const serverPid = Number(args.get("--server-pid") ?? "0");
const serverCpuSeconds = () => {
  if (!serverPid) return null;
  try {
    const rest = readFileSync(`/proc/${serverPid}/stat`, "utf8");
    const fields = rest
      .slice(rest.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/);
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return null;
  }
};

if (!pairingToken && !args.get("--access-token"))
  throw new Error("--pairing-token or --access-token required");

let accessToken = args.get("--access-token") ?? "";
if (!accessToken) {
  const tokenResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: pairingToken,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!tokenResponse.ok)
    throw new Error(`token exchange failed ${tokenResponse.status}: ${await tokenResponse.text()}`);
  accessToken = ((await tokenResponse.json()) as { access_token: string }).access_token;
}
const tokenOut = args.get("--token-out");
if (tokenOut)
  await import("node:fs/promises").then(({ writeFile }) => writeFile(tokenOut, accessToken));

const ticketResponse = await fetch(`${origin}/api/auth/websocket-ticket`, {
  method: "POST",
  headers: { authorization: `Bearer ${accessToken}` },
});
if (!ticketResponse.ok)
  throw new Error(`ticket failed ${ticketResponse.status}: ${await ticketResponse.text()}`);
const { ticket } = (await ticketResponse.json()) as { ticket: string };

const wsOrigin = origin.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
const socketUrl = `${wsOrigin}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
const layerSocket = Socket.layerWebSocket(socketUrl).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
);
const layerProtocol = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(layerSocket),
  Layer.provide(RpcSerialization.layerJson),
);

type SampleRow = { readonly worker: number; readonly samples: number[]; readonly errors: number };

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

const program = Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup);
  const runScenario = (scenario: string) => {
    const callRpc = Effect.fnUntraced(function* () {
      if (scenario === "project-list") {
        yield* client["projects.listEntries"]({ cwd });
      } else if (
        scenario === "terminal-churn" ||
        scenario === "terminal-open" ||
        scenario === "terminal-close"
      ) {
        const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const threadId = `bench-thread-${suffix}`;
        const terminalId = `bench-terminal-${suffix}`;
        const open = client["terminal.open"]({
          threadId,
          terminalId,
          cwd,
          cols: 80,
          rows: 24,
        });
        const close = client["terminal.close"]({ threadId, terminalId, deleteHistory: true });
        if (scenario === "terminal-open") {
          yield* open;
          yield* close.pipe(Effect.ignore);
        } else if (scenario === "terminal-close") {
          yield* open.pipe(Effect.ignore);
          yield* close;
        } else {
          yield* open;
          yield* close;
        }
      } else if (scenario === "config") {
        yield* client["server.getConfig"]({});
      } else if (scenario === "config-stream") {
        yield* client["subscribeServerConfig"]({
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          environmentThemes: true,
          usageLimitSources: true,
          hostPressure: true,
          usageLimitsCommand: true,
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
          modelCapabilityProfiles: true,
          discoveryDeltas: true,
          checkStampDeltas: true,
        }).pipe(Stream.runHead);
      } else {
        yield* client["server.probe"]({});
      }
    });
    const worker = (index: number) =>
      Effect.gen(function* () {
        const samples: number[] = [];
        let errors = 0;
        const stop = performance.now() + durationMs;
        while (performance.now() < stop) {
          const started = performance.now();
          const exit = yield* Effect.exit(callRpc());
          const elapsed = performance.now() - started;
          if (exit._tag === "Success") samples.push(elapsed);
          else {
            errors += 1;
            if (errors === 1) console.error(`worker ${index} first error: ${String(exit.cause)}`);
          }
        }
        return { worker: index, samples, errors } satisfies SampleRow;
      });
    return Effect.gen(function* () {
      const cpuBefore = serverCpuSeconds();
      const rows = yield* Effect.forEach(
        Array.from({ length: workers }, (_, index) => index),
        worker,
        { concurrency: "unbounded" },
      );
      const cpuAfter = serverCpuSeconds();
      const samples = rows.flatMap((row) => row.samples).sort((a, b) => a - b);
      const requests = samples.length;
      const cpuMsPerReq =
        cpuBefore !== null && cpuAfter !== null && requests > 0
          ? Number((((cpuAfter - cpuBefore) * 1000) / requests).toFixed(4))
          : null;
      return {
        scenario,
        workers,
        durationMs,
        requests,
        errors: rows.reduce((total, row) => total + row.errors, 0),
        p50: Number(percentile(samples, 0.5).toFixed(2)),
        p95: Number(percentile(samples, 0.95).toFixed(2)),
        mean: Number((samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length)).toFixed(2)),
        serverCpuMsPerReq: cpuMsPerReq,
        perWorker: rows.map((row) => row.samples.length),
      };
    });
  };
  const results = [];
  for (const scenario of scenarios) results.push(yield* runScenario(scenario));
  return results;
}).pipe(Effect.scoped, Effect.provide(layerProtocol));

try {
  console.log(JSON.stringify(await Effect.runPromise(program)));
} catch (error) {
  console.error(String(error));
  process.exit(1);
}
