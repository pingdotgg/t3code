import { expect, it } from "@effect/vitest";
import { CabriCodeCloudApi, CabriCodeCloudAuth } from "@t3tools/contracts/cabricodeCloud";
import * as HttpApi from "effect/http-api/HttpApi";

it("requires a credential on every cloud endpoint except setup and invitation previews", () => {
  const open: Array<string> = [];
  const guarded: Array<string> = [];
  HttpApi.reflect(CabriCodeCloudApi, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, middleware }) => {
      ([...middleware].some(({ key }) => key === CabriCodeCloudAuth.key) ? guarded : open).push(
        `${endpoint.method} ${endpoint.path}`,
      );
    },
  });
  expect(open).toEqual([
    "GET /v1/bootstrap/status",
    "POST /v1/bootstrap/setup",
    "GET /v1/invitations/:id/preview",
  ]);
  expect(guarded).toContain("GET /v1/orgs/:orgId/issues/stream");
});
