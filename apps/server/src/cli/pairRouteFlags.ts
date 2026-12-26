import { PairingDeviceLimit } from "@t3tools/contracts/auth";
import { PortSchema } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TAILSCALE_SERVE_PORT } from "@t3tools/tailscale";
import * as Flag from "effect/cli/Flag";

const tailscaleFlag = Flag.Boolean("tailscale").pipe(
  Flag.withDescription(
    "Publish the server over Tailscale Serve HTTPS and pair through the tailnet URL.",
  ),
  Flag.withDefault(false),
);

const tailscaleServePortFlag = Flag.Int("tailscale-serve-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("HTTPS port for Tailscale Serve when --tailscale is enabled."),
  Flag.withDefault(DEFAULT_TAILSCALE_SERVE_PORT),
);

export const pairRouteFlags = {
  tailscale: tailscaleFlag,
  tailscaleServePort: tailscaleServePortFlag,
  discover: Flag.Boolean("discover").pipe(
    Flag.withDescription(
      "Advertise the verified Tailscale host on the local network while this command is open (up to five minutes).",
    ),
    Flag.withDefault(false),
  ),
  autoPair: Flag.Int("auto-pair").pipe(
    Flag.withSchema(PairingDeviceLimit),
    Flag.withDescription(
      "Allow 1–100 of your own Tailscale devices to confirm pairing without a QR code for five minutes.",
    ),
    Flag.optional,
  ),
  devices: Flag.Int("devices").pipe(
    Flag.withSchema(PairingDeviceLimit),
    Flag.withDescription(
      "Number of pairings allowed with the same expiring QR code (1–100, default 1). Each exchange uses one slot.",
    ),
    Flag.optional,
  ),
};
