/**
 * Route coverage: no way into the server exists that entryPoints.ts does not name with its guard.
 * A new route, HTTP endpoint without the session middleware, or listener fails here until it is
 * listed, so its guard is decided and reviewable in one place.
 */
// @effect-diagnostics nodeBuiltinImport:off -- scans the server's own source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { EnvironmentAuthenticatedAuth, EnvironmentHttpApi } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as HttpApi from "effect/http-api/HttpApi";

import { RAW_ROUTES, SELF_AUTHENTICATED_API_ENDPOINTS, SIDE_LISTENERS } from "./entryPoints.ts";

const SRC = NodePath.join(import.meta.dirname, "..");
const sources = NodeFS.readdirSync(SRC, { recursive: true })
  .map(String)
  .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|testkit|testUtils\//.test(file))
  .map((file) => ({ file: file.split(NodePath.sep).join("/"), text: "" }))
  .map((entry) => ({
    ...entry,
    text: NodeFS.readFileSync(NodePath.join(SRC, entry.file), "utf8"),
  }));

const ROUTE_CALL = /(?:HttpRouter|router)\.add\(\s*("[A-Z*]+")\s*,\s*([^,\n]+?)\s*,/g;

describe("entry points", () => {
  it("lists every route added to the router, and nothing that is gone", () => {
    const found = sources.flatMap(({ file, text }) =>
      [...text.matchAll(ROUTE_CALL)].map(
        (match) => `${file} ${JSON.parse(match[1]!) as string} ${match[2]}`,
      ),
    );
    expect(found.length).toBeGreaterThan(20);
    expect(found.toSorted()).toEqual(RAW_ROUTES.map((route) => route.key).toSorted());
  });

  it("lets no typed HTTP endpoint skip the session middleware unless it is listed", () => {
    const unguarded: Array<string> = [];
    HttpApi.reflect(EnvironmentHttpApi, {
      onGroup: () => {},
      onEndpoint: ({ group, endpoint, middleware }) => {
        if (![...middleware].some((service) => service.key === EnvironmentAuthenticatedAuth.key)) {
          unguarded.push(`${group.identifier}.${endpoint.identifier}`);
        }
      },
    });
    expect(unguarded.toSorted()).toEqual(Object.keys(SELF_AUTHENTICATED_API_ENDPOINTS).toSorted());
  });

  it("lists every server that listens on a socket of its own", () => {
    const listening = sources
      .filter(({ file, text }) => file !== "server.ts" && /\bcreateServer\b/.test(text))
      .map(({ file }) => file);
    expect(listening.toSorted()).toEqual(Object.keys(SIDE_LISTENERS).toSorted());
  });

  it("gives every public entry point its reason", () => {
    const guards = [
      ...RAW_ROUTES.map((route) => route.guard),
      ...Object.values(SELF_AUTHENTICATED_API_ENDPOINTS),
    ];
    for (const guard of guards) {
      if (guard.kind === "public") expect(guard.reason.length).toBeGreaterThan(20);
    }
  });
});
