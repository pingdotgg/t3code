import * as NodeFS from "node:fs";

import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { Http } from "./http.ts";
import {
  clearSourceMaps,
  EAS_PROJECT_ID,
  ingest,
  MAX_BODY_BYTES,
  type ObserveSignal,
  type TelemetryConfig,
} from "./telemetry.ts";
import { recordingHttp } from "./testKit.ts";

const UPDATE_ID = "0198e8a4-1111-7000-8000-000000000001";
const BUILD_ID = "0198e8a4-2222-7000-8000-000000000002";
/** Maps generated column 12 of the one-line bundle to `src/App.tsx` 1:2. */
const SOURCE_MAP = JSON.stringify({ version: 3, sources: ["src/App.tsx"], mappings: "AAAA,UAAE" });
const STACK = "Error: x\n    at render (address at index.android.bundle:1:12)";

const config: TelemetryConfig = {
  axiomToken: "axiom-ingest-token",
  datasets: { logs: "mobile-logs", metrics: "mobile-metrics", traces: "mobile-traces" },
  r2: {
    endpoint: "https://acct.r2.test",
    bucketName: "maps",
    accessKeyId: "id",
    secretAccessKey: "secret",
  },
};

// R2 answers from `objects`; Axiom with `reply`. Records every request.
function fakeHttp(
  objects: Readonly<Record<string, string>> = {},
  reply: { status: number; text: string; headers?: Record<string, string> } = {
    status: 200,
    text: "{}",
    headers: { "content-type": "application/json" },
  },
) {
  const r2Reads: Array<string> = [];
  const forwarded: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const { http } = recordingHttp(({ url, headers, body }) => {
    if (url.startsWith("https://acct.r2.test/maps/")) {
      const key = url.slice("https://acct.r2.test/maps/".length);
      r2Reads.push(key);
      const object = objects[key];
      return { status: object === undefined ? 404 : 200, text: () => object ?? "" };
    }
    forwarded.push({ url, headers, body });
    return {
      status: reply.status,
      text: () => reply.text,
      headers: { get: (name) => reply.headers?.[name] ?? null },
    };
  });
  return { http, r2Reads, forwarded };
}

const send = (
  http: Http,
  signal: ObserveSignal,
  body: unknown,
  options: { admit?: boolean; mayLoadMap?: boolean } = {},
) =>
  ingest({
    signal,
    body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
    http,
    config,
    nowMs: 0,
    admit: () => options.admit ?? true,
    mayLoadMap: () => options.mayLoadMap ?? true,
  });

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** One resource's JS exception, as Observe reports it from the app's bundle. */
const exceptionResource = (resource: ReadonlyArray<ReturnType<typeof str>>, stack = STACK) => ({
  resource: { attributes: resource },
  scopeLogs: [
    {
      logRecords: [
        { attributes: [str("expo.error.source", "global"), str("exception.stacktrace", stack)] },
      ],
    },
  ],
});

/** Each forwarded exception record's string attributes. */
const forwardedExceptions = (body: string) =>
  (
    JSON.parse(body) as {
      resourceLogs: Array<{
        scopeLogs: Array<{
          logRecords: Array<{ attributes: Array<{ key: string; value: { stringValue: string } }> }>;
        }>;
      }>;
    }
  ).resourceLogs.map((resourceLogs) =>
    Object.fromEntries(
      resourceLogs.scopeLogs[0]!.logRecords[0]!.attributes.map(({ key, value }) => [
        key,
        value.stringValue,
      ]),
    ),
  );

beforeEach(clearSourceMaps);

describe("ingest", () => {
  it("forwards each signal to its Axiom dataset with the ingest token", () => {
    const { http, forwarded } = fakeHttp();
    for (const signal of ["logs", "metrics", "traces"] as const) {
      expect(send(http, signal, { resourceMetrics: [] }).status).toBe(200);
    }
    expect(forwarded.map(({ url, headers }) => [url, headers["x-axiom-dataset"]])).toEqual([
      ["https://api.axiom.co/v1/logs", "mobile-logs"],
      ["https://api.axiom.co/v1/metrics", "mobile-metrics"],
      ["https://api.axiom.co/v1/traces", "mobile-traces"],
    ]);
    expect(forwarded[0]!.headers.authorization).toBe("Bearer axiom-ingest-token");
  });

  it("passes Axiom's status and Retry-After back for Observe's retries", () => {
    const { http } = fakeHttp(
      {},
      { status: 429, text: '{"message":"slow down"}', headers: { "retry-after": "17" } },
    );
    expect(send(http, "metrics", {})).toEqual({
      status: 429,
      body: '{"message":"slow down"}',
      headers: { "retry-after": "17" },
    });
  });

  it("symbolicates JS exceptions with the OTA update's map, else the build's", () => {
    const { http, forwarded } = fakeHttp({
      [`android/ota/${UPDATE_ID}.map`]: SOURCE_MAP,
      [`ios/build/${BUILD_ID}.map`]: SOURCE_MAP,
    });
    send(http, "logs", {
      resourceLogs: [
        exceptionResource([
          str("os.type", "linux"),
          str("expo.app.update_id", UPDATE_ID),
          str("expo.eas_build.id", BUILD_ID),
        ]),
        exceptionResource([str("os.type", "darwin"), str("expo.eas_build.id", BUILD_ID)]),
      ],
    });
    const symbolicated = (key: string) => ({
      "expo.error.source": "global",
      "exception.stacktrace": "Error: x\n    at render (src/App.tsx:1:3)",
      "relay.symbolication.source_map": key,
      "relay.symbolication.status": "symbolicated",
      "relay.symbolication.raw_stacktrace": STACK,
    });
    expect(forwardedExceptions(forwarded[0]!.body)).toEqual([
      symbolicated(`android/ota/${UPDATE_ID}.map`),
      symbolicated(`ios/build/${BUILD_ID}.map`),
    ]);
  });

  it("forwards the stack untouched when the OTA update's map is missing", () => {
    // The build's map describes the embedded bundle, not the update that threw.
    const { http, forwarded } = fakeHttp({ [`android/build/${BUILD_ID}.map`]: SOURCE_MAP });
    send(http, "logs", {
      resourceLogs: [
        exceptionResource([
          str("os.type", "linux"),
          str("expo.app.update_id", UPDATE_ID),
          str("expo.eas_build.id", BUILD_ID),
        ]),
      ],
    });
    expect(forwardedExceptions(forwarded[0]!.body)).toEqual([
      {
        "expo.error.source": "global",
        "exception.stacktrace": STACK,
        "relay.symbolication.status": "source_map_missing",
      },
    ]);
  });

  it("says why a stack stayed minified, without the iOS install path", () => {
    const { http, forwarded } = fakeHttp({ [`ios/build/${BUILD_ID}.map`]: "{}" });
    const iosStack =
      "Error: x\n    at render (address at /private/var/containers/Bundle/Application/" +
      "0C1D/T3Code.app/main.jsbundle:1:12)";
    send(http, "logs", {
      resourceLogs: [
        exceptionResource([str("os.type", "linux")]),
        exceptionResource([str("os.type", "darwin"), str("expo.eas_build.id", BUILD_ID)], iosStack),
      ],
    });
    expect(forwardedExceptions(forwarded[0]!.body)).toEqual([
      {
        "expo.error.source": "global",
        "exception.stacktrace": STACK,
        "relay.symbolication.status": "no_bundle_id",
      },
      {
        "expo.error.source": "global",
        "exception.stacktrace": "Error: x\n    at render (address at main.jsbundle:1:12)",
        "relay.symbolication.status": "source_map_invalid",
      },
    ]);
  });

  it("marks the native abort that follows a fatal JS error in the same session", () => {
    const { http, forwarded } = fakeHttp();
    const fatal = { key: "expo.error.is_fatal", value: { boolValue: true } };
    const crash = (session: string, source: string) => ({
      attributes: [str("expo.error.source", source), str("session.id", session), fatal],
    });
    send(http, "logs", {
      resourceLogs: [
        {
          resource: { attributes: [str("os.type", "darwin")] },
          scopeLogs: [
            {
              logRecords: [
                crash("a", "global"),
                crash("a", "nativeCrash"),
                crash("b", "nativeCrash"),
              ],
            },
          ],
        },
      ],
    });
    const records = (
      JSON.parse(forwarded[0]!.body) as {
        resourceLogs: Array<{
          scopeLogs: Array<{ logRecords: Array<{ attributes: Array<{ key: string }> }> }>;
        }>;
      }
    ).resourceLogs[0]!.scopeLogs[0]!.logRecords;
    expect(
      records.map((record) =>
        record.attributes.some((attribute) => attribute.key === "relay.crash.js_fatal"),
      ),
    ).toEqual([false, true, false]);
  });

  it("answers 413 for a body over the cap and 429 past a rate limit, forwarding neither", () => {
    const { http, forwarded } = fakeHttp();
    expect(send(http, "logs", "x".repeat(MAX_BODY_BYTES + 1)).status).toBe(413);
    expect(send(http, "logs", {}, { admit: false })).toMatchObject({
      status: 429,
      headers: { "retry-after": "60" },
    });
    expect(forwarded).toEqual([]);
  });

  it("reads a map once while it stays cached, and skips reading past the load cap", () => {
    const body = {
      resourceLogs: [
        exceptionResource([str("os.type", "darwin"), str("expo.eas_build.id", BUILD_ID)]),
      ],
    };
    const { http, r2Reads, forwarded } = fakeHttp({ [`ios/build/${BUILD_ID}.map`]: SOURCE_MAP });
    send(http, "logs", body);
    send(http, "logs", body);
    expect(r2Reads).toEqual([`ios/build/${BUILD_ID}.map`]);
    expect(forwardedExceptions(forwarded[1]!.body)[0]!["relay.symbolication.status"]).toBe(
      "symbolicated",
    );

    clearSourceMaps();
    send(http, "logs", body, { mayLoadMap: false });
    expect(r2Reads).toHaveLength(1);
    expect(forwardedExceptions(forwarded[2]!.body)[0]).toMatchObject({
      "exception.stacktrace": STACK,
      "relay.symbolication.status": "source_map_unavailable",
    });
  });

  it("routes for the mobile app's EAS project", () => {
    const appConfig = NodeFS.readFileSync(
      new URL("../../../../apps/mobile/app.config.ts", import.meta.url),
      "utf8",
    );
    expect(appConfig).toContain(`projectId: "${EAS_PROJECT_ID}"`);
  });
});
