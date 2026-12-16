import { describe, expect, it } from "vite-plus/test";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";

import { RelayAgentActivitySnapshotEndpoint, RelayAgentActivitySnapshotResponse } from "./relay.ts";

describe("RelayAgentActivitySnapshot", () => {
  it("decodes an older global snapshot without inventing filter support", () => {
    const decode = Schema.decodeUnknownSync(RelayAgentActivitySnapshotResponse);
    expect(decode({ aggregate: null })).toEqual({ aggregate: null });
    expect(decode({ aggregate: null, excludedEnvironmentIds: [] })).toEqual({
      aggregate: null,
      excludedEnvironmentIds: [],
    });
  });
  it("decodes absent, single and repeated exclusion query values", () => {
    const decode = Schema.decodeUnknownSync(
      RelayAgentActivitySnapshotEndpoint.query as HttpApiEndpoint.Query<
        typeof RelayAgentActivitySnapshotEndpoint
      >,
    );
    expect(decode({})).toEqual({});
    expect(decode({ excludedEnvironmentIds: "local" })).toEqual({
      excludedEnvironmentIds: ["local"],
    });
    expect(decode({ excludedEnvironmentIds: ["local", "other"] })).toEqual({
      excludedEnvironmentIds: ["local", "other"],
    });
  });
});
