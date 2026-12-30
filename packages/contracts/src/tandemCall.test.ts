import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import fixtures from "./tandemCall.fixtures.json" with { type: "json" };
import { TandemCallClientFrame, TandemCallGrant, TandemCallServerFrame } from "./tandemCall.ts";

// The Swift, Python and TruSphere ends test against the same file.
describe("tandem call fixtures", () => {
  it.each([
    ["grants", TandemCallGrant, fixtures.grants],
    ["client frames", TandemCallClientFrame, fixtures.client],
    ["server frames", TandemCallServerFrame, fixtures.server],
  ] as const)("%s round-trip unchanged", (_name, schema, frames) => {
    const codec = Schema.Array(schema as Schema.Codec<unknown>);
    const decoded = Schema.decodeSync(codec, { onExcessProperty: "error" })(frames);
    expect(Schema.encodeSync(codec)(decoded)).toEqual(frames);
  });
});
