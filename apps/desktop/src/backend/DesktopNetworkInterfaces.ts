import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface DesktopNetworkInterfaceInfo {
  readonly address: string;
  readonly family: string | number;
  readonly internal: boolean;
  readonly netmask?: string;
  readonly mac?: string;
  readonly cidr?: string | null;
  readonly scopeid?: number;
}

export type NetworkInterfaces = Readonly<
  Record<string, readonly DesktopNetworkInterfaceInfo[] | undefined>
>;

export class DesktopNetworkInterfacesReadError extends Schema.TaggedError<DesktopNetworkInterfacesReadError>()(
  "DesktopNetworkInterfacesReadError",
  {
    platform: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read desktop network interfaces on ${this.platform}.`;
  }
}

export class DesktopNetworkInterfaces extends Context.Service<
  DesktopNetworkInterfaces,
  {
    readonly read: Effect.Effect<NetworkInterfaces>;
  }
>()("@t3tools/desktop/backend/DesktopNetworkInterfaces") {}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  return DesktopNetworkInterfaces.of({
    read: Effect.try({
      try: () => NodeOS.networkInterfaces(),
      catch: (cause) => new DesktopNetworkInterfacesReadError({ platform, cause }),
    }).pipe(Effect.orDie),
  });
});

export const layer = Layer.effect(DesktopNetworkInterfaces, make);

const MAX_TCP_PORT = 65_535;

// Binding a link-local IPv6 address needs its interface's scope id.
const isLinkLocalIpv6 = (address: string): boolean => /^fe[89ab][0-9a-f]:/i.test(address);

/**
 * First port from `startPort` that every host in `hosts` and every address of this machine can
 * bind. Windows and macOS let a wildcard bind succeed while another process holds the port on one
 * address, such as Tailscale Serve on the Tailscale IP, and mirrored WSL then refuses the port.
 */
export const findPortFreeOnEveryAddress = Effect.fn(
  "DesktopNetworkInterfaces.findPortFreeOnEveryAddress",
)(function* (input: { readonly startPort: number; readonly hosts: ReadonlyArray<string> }) {
  const net = yield* NetService.NetService;
  const interfaces = yield* (yield* DesktopNetworkInterfaces).read;
  const addresses = [
    ...new Set(
      Object.values(interfaces).flatMap((entries) =>
        (entries ?? [])
          .map((entry) => entry.address)
          .filter((address) => !isLinkLocalIpv6(address) && !input.hosts.includes(address)),
      ),
    ),
  ];
  // An address that went away or cannot be bound holds no port.
  const isFreeOn = (port: number, address: string) =>
    net
      .probeListenOnHost(port, address)
      .pipe(Effect.catchTags({ NetListenError: () => Effect.succeed(true) }));

  for (let port = input.startPort; port <= MAX_TCP_PORT; port += 1) {
    let free = true;
    for (const host of input.hosts) {
      if (!(yield* net.canListenOnHost(port, host))) {
        free = false;
        break;
      }
    }
    for (const address of free ? addresses : []) {
      if (!(yield* isFreeOn(port, address))) {
        free = false;
        break;
      }
    }
    if (free) return Option.some(port);
  }
  return Option.none<number>();
});
