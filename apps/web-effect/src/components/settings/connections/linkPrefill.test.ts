import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { linkAddressPrefill, linkAddressTarget } from "./linkPrefill.ts";

const SOURCE = EnvironmentId.make("env-laptop");
const TARGET = EnvironmentId.make("env-vps");

describe("link prefill from the environments map", () => {
  const prefill = linkAddressPrefill({
    kind: "link",
    sourceEnvironmentId: SOURCE,
    path: "pairing-code",
    renews: true,
    target: {
      kind: "address",
      addresses: ["https://vps.tailnet.ts.net", "http://10.0.0.5:3773"],
      saved: true,
      expected: { environmentId: TARGET, label: "VPS" },
    },
  });

  it("renews a link at the source's saved addresses, as the machine it names", () => {
    assert.deepStrictEqual(linkAddressTarget(" https://vps.tailnet.ts.net ", prefill), {
      urls: ["https://vps.tailnet.ts.net", "http://10.0.0.5:3773"],
      expected: { environmentId: TARGET, label: "VPS" },
    });
  });

  it("links an edited address alone, naming no machine", () => {
    assert.deepStrictEqual(linkAddressTarget("https://other.example.com", prefill), {
      urls: ["https://other.example.com"],
      expected: null,
    });
  });
});
