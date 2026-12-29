import { PortSchema } from "@t3tools/contracts/baseSchemas";
import type { forwardIroh, IrohForward } from "@t3tools/iroh";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type IrohAddress, irohLocalHost, parseIrohUrl } from "@t3tools/shared/irohUrl";
import { getPairingTokenFromUrl, readPairingAppLink } from "@t3tools/shared/remote";
import { parseUrl } from "@t3tools/shared/url";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { buildPairingUrl } from "../startupAccess.ts";
import { probeEnvironmentDescriptor } from "./pair.ts";

type ForwardOptions = Parameters<typeof forwardIroh>[0];

// Longer than the forwarder's own 20 second dial limit, so a slow first dial can finish.
const FIRST_ANSWER_TIMEOUT = "25 seconds";

export class LocalPortTakenError extends Schema.TaggedError<LocalPortTakenError>()(
  "LocalPortTakenError",
  { port: Schema.Number },
) {
  override get message(): string {
    return `Port ${String(this.port)} is not available on this computer. Choose another with --port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export function parseIrohLink(
  link: string,
): { readonly address: IrohAddress; readonly token: string | null } | null {
  const target = readPairingAppLink(link) ?? link.trim();
  const address = parseIrohUrl(target);
  const url = parseUrl(target);
  return address === null || url === null ? null : { address, token: getPairingTokenFromUrl(url) };
}

/** Browser sign-in belongs to one port, so each machine keeps its own, below the ephemeral range. */
export const defaultLocalPort = (endpointId: string): number =>
  20_000 + (Number.parseInt(endpointId.slice(0, 8), 16) % 12_000);

const openForward = (options: Omit<ForwardOptions, "port">, port: number) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => (await import("@t3tools/iroh")).forwardIroh({ ...options, port }),
      catch: (cause) =>
        // Windows reserves port ranges for Hyper-V and WSL, and refuses them with EACCES.
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === "EADDRINUSE" || cause.code === "EACCES")
          ? new LocalPortTakenError({ port })
          : new CliError.UserError({
              cause: `Could not open the iroh connection: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
    }),
    (forward) => Effect.promise(() => forward.close()),
  );

/** Opens the forward, checks that a T3 server answers through it, and prints the address to open. */
export const startIrohForward = Effect.fn("iroh.startForward")(function* (input: {
  readonly options: Omit<ForwardOptions, "port">;
  readonly token: string | null;
  readonly port: Option.Option<number>;
}) {
  const { options } = input;
  const usual = defaultLocalPort(options.remote.endpointId);
  const forward = yield* Option.match(input.port, {
    onSome: (port) => openForward(options, port),
    onNone: () =>
      openForward(options, usual).pipe(
        Effect.catchTags({ LocalPortTakenError: () => openForward(options, 0) }),
      ),
  });
  const probed = yield* probeEnvironmentDescriptor(
    `http://127.0.0.1:${forward.port}`,
    FIRST_ANSWER_TIMEOUT,
  ).pipe(
    // The probe's own limit ends at the response headers.
    Effect.timeoutOrElse({
      duration: FIRST_ANSWER_TIMEOUT,
      orElse: () => Effect.succeed({ _tag: "unreachable" } as const),
    }),
  );
  if (probed._tag !== "descriptor") {
    return yield* new CliError.UserError({
      cause:
        probed._tag === "unreachable"
          ? "That machine did not answer over iroh. Check that it is on and that iroh is turned on in its T3 Code settings."
          : "That machine answered over iroh, but not as a T3 Code server.",
    });
  }
  const baseUrl = `http://${irohLocalHost(options.remote.endpointId, forward.port)}`;
  if (Option.isNone(input.port) && forward.port !== usual) {
    yield* Console.log(
      `Port ${usual} is not available, so this run uses ${forward.port}. Your browser may ask you to pair again.`,
    );
  }
  const onMac = (yield* HostProcess.Platform) === "darwin";
  yield* Console.log(
    [
      `Connected to ${probed.descriptor.label}.`,
      `Open ${input.token === null ? baseUrl : buildPairingUrl(baseUrl, input.token)}`,
      ...(onMac ? ["If Safari cannot find this address, use another browser."] : []),
      "Keep this running while you use it. Press Ctrl+C to stop.",
    ].join("\n"),
  );
  return forward;
});

/** Reports each change of path until interrupted. */
export const watchIrohPath = Effect.fn("iroh.watchPath")(function* (
  forward: Pick<IrohForward, "path" | "networkChange">,
) {
  let reported: string | undefined;
  let checkedAt = yield* Clock.currentTimeMillis;
  while (true) {
    const kind = forward.path()?.kind;
    if (kind !== reported) {
      reported = kind;
      yield* Console.log(
        kind === undefined
          ? "Not connected. It reconnects when your browser tries again."
          : kind === "direct"
            ? "Connected directly."
            : "Connected through a relay, which is slower.",
      );
    }
    yield* Effect.sleep("2 seconds");
    const now = yield* Clock.currentTimeMillis;
    // A gap this long means the computer slept, and may have woken on another network.
    if (now - checkedAt > 10_000) {
      yield* Effect.promise(() => forward.networkChange().catch(() => undefined));
    }
    checkedAt = now;
  }
});

const irohConnectCommand = Command.make("connect", {
  link: Argument.String("link").pipe(
    Argument.withDescription("The iroh link that `t3 pair` prints on the other machine."),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(PortSchema),
    Flag.withDescription("Local port to open. Defaults to a fixed port for each machine."),
    Flag.optional,
  ),
  relay: Flag.String("relay").pipe(
    Flag.withDescription(
      "HTTPS URL of a relay to use instead of iroh's public relays. Repeat for more than one.",
    ),
    Flag.atLeast(0),
  ),
}).pipe(
  Command.withDescription("Open a T3 Code server on another machine in this computer's browser."),
  Command.withHandler(
    Effect.fnUntraced(function* ({ link, port, relay }) {
      const parsed = parseIrohLink(link);
      if (parsed === null) {
        return yield* new CliError.UserError({
          cause:
            "That is not an iroh link. Run `t3 pair` on the other machine and copy its iroh link.",
        });
      }
      if (relay.some((url) => parseUrl(url)?.protocol !== "https:")) {
        return yield* new CliError.UserError({ cause: "--relay needs an https:// URL." });
      }
      const forward = yield* startIrohForward({
        options: { remote: parsed.address, relayUrls: relay },
        token: parsed.token,
        port,
      });
      return yield* watchIrohPath(forward);
    }, Effect.scoped),
  ),
);

export const irohCommand = Command.make("iroh").pipe(
  Command.withDescription("Reach T3 Code on another machine over iroh, without a VPN or tunnel."),
  Command.withSubcommands([irohConnectCommand]),
);
