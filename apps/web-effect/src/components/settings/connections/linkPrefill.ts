import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetLinkOffer } from "@t3tools/client-runtime/environments-map";
import * as Schema from "effect/Schema";

const ExpectedMachine = Schema.Struct({ environmentId: EnvironmentId, label: Schema.String });
type ExpectedMachine = typeof ExpectedMachine.Type;

/** apps/web's LinkEnvironmentPrefill for an address the map knows for the machine. */
export const LinkAddressPrefill = Schema.Struct({
  address: Schema.String,
  /** More addresses for the same machine, used while `address` is left as is. */
  alternateAddresses: Schema.Array(Schema.String),
  /** The machine that must answer there, while `address` is left as is. */
  expected: Schema.NullOr(ExpectedMachine),
});
export type LinkAddressPrefill = typeof LinkAddressPrefill.Type;

export const linkAddressPrefill = (
  offer: Extract<FleetLinkOffer, { kind: "link" }>,
): LinkAddressPrefill | null => {
  if (offer.target.kind !== "address") return null;
  const [address = "", ...alternateAddresses] = offer.target.addresses;
  return { address, alternateAddresses, expected: offer.target.expected ?? null };
};

/**
 * Where a link at a typed address goes, and the machine it must reach there. Only this app's own
 * addresses, or the machine the dialog opened for at its address, name a machine.
 */
export const linkAddressTarget = (
  typed: string,
  prefill: LinkAddressPrefill | null,
): { readonly urls: ReadonlyArray<string>; readonly expected: ExpectedMachine | null } => {
  const url = typed.trim();
  return prefill !== null && url === prefill.address.trim()
    ? { urls: [url, ...prefill.alternateAddresses], expected: prefill.expected }
    : { urls: [url], expected: null };
};
