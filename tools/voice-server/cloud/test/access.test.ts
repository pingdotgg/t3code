/**
 * The access layer's spec (src/access.ts): every way in is declared, nothing undeclared gets
 * through, every decision names its reason, and the log never carries a token. Attack families
 * that apply to gils-voice: authentication edges, path tricks, cross-actor calls, log leaks.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  accessLine,
  decide,
  DEVICE_ROUTES,
  errorLine,
  matchRoute,
  ROUTES,
  type Action,
  type Actor,
} from "../src/access.ts";
import { OUTBOUND } from "../src/outbound.ts";

const host: Actor = { kind: "host", host: "gerrit-pc", role: "admin" };
const device: Actor = { kind: "device", deviceId: "6f1c2a4e-0000-4000-8000-000000000001" };
const anon: Actor = { kind: "anon" };
const source = (file: string) =>
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");

const ALL_ACTIONS = [
  "health.read",
  "transcribe",
  "budget.read",
  "vocabulary.read",
  "vocabulary.history",
  "vocabulary.write",
  "device.issue",
  "device.list",
  "device.revoke",
  "analytics.forward",
  "job.info",
  "job.upload",
  "job.read",
  "job.ack",
  "job.retry",
  "job.claim",
] as const satisfies ReadonlyArray<Action>;
// Fails to compile when an action is added to the union but not to the list above.
type Missing = Exclude<Action, (typeof ALL_ACTIONS)[number]>;
const noneMissing: Missing extends never ? true : false = true;

describe("route coverage", () => {
  const routes = [...ROUTES, ...DEVICE_ROUTES];
  it("declares every action by exactly one route kind, and every route is reached by a handler", () => {
    expect(noneMissing).toBe(true);
    expect(new Set(routes.map((route) => route.action))).toEqual(new Set(ALL_ACTIONS));
    const handled = new Set(
      [...source("src/index.ts").matchAll(/case "([a-z.]+)"/g)].map((found) => found[1]),
    );
    handled.add("health.read");
    for (const action of ALL_ACTIONS) expect(handled, action).toContain(action);
  });
  it("gives every public route its reason, and only /health is public", () => {
    const open = routes.filter((route) => typeof route.admits === "object");
    expect(open.map((route) => route.entry)).toEqual(["GET /health"]);
  });
  it("keeps phone routes for devices and the rest for hosts", () => {
    for (const route of DEVICE_ROUTES) expect(route.admits).toBe("device");
    for (const route of ROUTES.filter((r) => typeof r.admits !== "object")) {
      expect(route.admits).toBe("host");
    }
  });
});

describe("authentication edges", () => {
  it("answers every non-public route without a valid token with 401, before routing", () => {
    for (const route of [...ROUTES, ...DEVICE_ROUTES]) {
      if (typeof route.admits === "object") continue;
      const path = route.path.source.replace(/\\\//g, "/").replace(/^\^|\$$/g, "");
      const match = { route, param: undefined };
      expect(decide(anon, match), path).toMatchObject({ allow: false, status: 401 });
    }
    // An unknown route reads the same as a known one, so routes cannot be probed anonymously.
    expect(decide(anon, matchRoute(ROUTES, "GET", "/v1/secret"))).toMatchObject({ status: 401 });
  });
  it("lets a device reach no host call and a host no phone call", () => {
    for (const route of ROUTES.filter((r) => typeof r.admits !== "object")) {
      expect(decide(device, { route, param: undefined })).toMatchObject({
        allow: false,
        reason: "wrong-actor",
        status: 404,
      });
    }
    for (const route of DEVICE_ROUTES) {
      expect(decide(host, { route, param: "job-1" })).toMatchObject({ allow: false, status: 404 });
    }
  });
  it("names the grant that allowed a call", () => {
    expect(decide(host, matchRoute(ROUTES, "PUT", "/v1/vocabulary"))).toEqual({
      allow: true,
      reason: "host token of gerrit-pc (role admin)",
    });
    expect(decide(device, matchRoute(DEVICE_ROUTES, "GET", "/v1/jobs/voice-1"))).toEqual({
      allow: true,
      reason: `device token ${(device as { deviceId: string }).deviceId}`,
    });
  });
});

describe("path and method tricks", () => {
  it.each([
    ["GET", "/v1/budget/"],
    ["GET", "//v1/budget"],
    ["GET", "/V1/budget"],
    ["GET", "/v1/%62udget"],
    ["HEAD", "/v1/budget"],
    ["OPTIONS", "/v1/devices"],
    ["POST", "/v1/vocabulary"],
    ["DELETE", "/v1/devices/../budget"],
    ["DELETE", "/v1/devices/not-a-uuid"],
    ["GET", "/v1/vocabulary/1e3"],
    ["POST", "/v1/analytics/../devices"],
    ["POST", "/v1/analytics/other"],
  ])("%s %s matches no host route", (method, path) => {
    expect(matchRoute(ROUTES, method, path)).toBeNull();
    expect(decide(host, matchRoute(ROUTES, method, path))).toMatchObject({ status: 404 });
  });
  it.each([
    ["GET", "/v1/jobs/../info"],
    ["GET", "/v1/jobs/%2e%2e"],
    ["PUT", "/v1/jobs/a/b"],
    ["POST", "/v1/jobs/voice-1/send"],
    ["PUT", "/v1/live/voice-1"],
    ["DELETE", "/v1/jobs/voice-1"],
    ["GET", "/v1/devices"],
    ["POST", "/v1/transcribe"],
  ])("%s %s matches no phone route", (method, path) => {
    expect(matchRoute(DEVICE_ROUTES, method, path)).toBeNull();
  });
});

describe("access log", () => {
  const token = "A".repeat(43);
  it("logs every deny, allowed writes, and no plain read", () => {
    const denied = accessLine(
      anon,
      matchRoute(ROUTES, "GET", "/v1/budget"),
      decide(anon, null),
      "GET",
    );
    expect(denied).toMatchObject({
      evt: "access",
      app: "gils-voice",
      decision: "deny",
      actor: "anon",
    });
    const write = matchRoute(DEVICE_ROUTES, "PUT", "/v1/jobs/voice-1");
    expect(accessLine(device, write, decide(device, write), "PUT")).toEqual({
      evt: "access",
      app: "gils-voice",
      entry: "PUT /d/:token/v1/jobs/:id",
      action: "job.upload",
      decision: "allow",
      reason: `device token ${(device as { deviceId: string }).deviceId}`,
      actor: `link:${(device as { deviceId: string }).deviceId}`,
      resource: `job:${(device as { deviceId: string }).deviceId}/voice-1`,
    });
    const read = matchRoute(DEVICE_ROUTES, "GET", "/v1/jobs/voice-1");
    expect(accessLine(device, read, decide(device, read), "GET")).toBeNull();
  });
  it("never writes a path, so a phone's device token stays out of the logs", () => {
    const lines = [
      accessLine(anon, matchRoute(DEVICE_ROUTES, "GET", "/v1/info"), decide(anon, null), "GET"),
      accessLine(anon, null, decide(anon, null), "GET"),
      errorLine(
        device,
        matchRoute(DEVICE_ROUTES, "PUT", "/v1/jobs/x"),
        "PUT",
        new TypeError(token),
      ),
    ];
    for (const line of lines) expect(JSON.stringify(line)).not.toContain(token);
    expect(lines[2]).toMatchObject({ decision: "deny", reason: "error: TypeError" });
  });
});

describe("ways out", () => {
  const files = NodeFS.readdirSync(NodePath.join(import.meta.dirname, "..", "src"), {
    recursive: true,
  })
    .map(String)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file}`);
  it("makes no fetch of its own", () => {
    for (const file of files) expect(source(file), file).not.toMatch(/(?<!async )\bfetch\s*\(/);
  });
  it("uses each outbound binding only in the file the registry names", () => {
    for (const { binding, file } of OUTBOUND) {
      for (const other of files) {
        if (other === file) continue;
        expect(source(other), `${binding} in ${other}`).not.toMatch(
          new RegExp(`env\\.${binding}\\b`),
        );
      }
    }
  });
  it("lists every binding the Worker holds", () => {
    const wrangler = source("wrangler.jsonc");
    expect(wrangler).toContain('"binding": "AI"');
    expect(wrangler).toContain('"binding": "ANALYTICS"');
    expect(OUTBOUND.map((entry) => entry.binding).toSorted()).toEqual(["AI", "ANALYTICS"]);
  });
});
