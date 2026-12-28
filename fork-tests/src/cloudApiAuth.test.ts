import { expect, it } from "@effect/vitest";
import {
  CabriCodeCloudApi,
  CabriCodeCloudAuth,
  CabriCodeSessionAuth,
} from "@t3tools/contracts/cabricodeCloud";
import * as HttpApi from "effect/http-api/HttpApi";

it("requires a credential on every cloud endpoint except setup, invitation previews and shared links", () => {
  const open: Array<string> = [];
  const guarded: Array<string> = [];
  const sessionOnly: Array<string> = [];
  HttpApi.reflect(CabriCodeCloudApi, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, middleware }) => {
      const keys = [...middleware].map(({ key }) => key);
      const list = keys.includes(CabriCodeCloudAuth.key)
        ? guarded
        : keys.includes(CabriCodeSessionAuth.key)
          ? sessionOnly
          : open;
      list.push(`${endpoint.method} ${endpoint.path}`);
    },
  });
  expect(open).toEqual([
    "GET /v1/bootstrap/status",
    "POST /v1/bootstrap/setup",
    "GET /v1/invitations/:id/preview",
    "GET /v1/shared-threads/:snapshotId",
  ]);
  // An agent holds API keys and machine credentials, and must not be able to publish with them.
  expect(sessionOnly).toEqual([
    "POST /v1/orgs/:orgId/shared-threads",
    "GET /v1/orgs/:orgId/shared-threads",
    "DELETE /v1/orgs/:orgId/shared-threads/:snapshotId",
  ]);
  expect(guarded).toContain("GET /v1/orgs/:orgId/issues/stream");
});
