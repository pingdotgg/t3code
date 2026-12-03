import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  SandboxCreateRequest,
  SandboxCreateResponse,
  SandboxProviderRef,
  SandboxStatusResponse,
  SandboxWakeRequest,
  SandboxWakeResponse,
} from "./sandbox.ts";

const decodeRef = Schema.decodeUnknownExit(SandboxProviderRef);
const decodeCreateRequest = Schema.decodeUnknownExit(SandboxCreateRequest);
const decodeCreateResponse = Schema.decodeUnknownExit(SandboxCreateResponse);
const decodeStatusResponse = Schema.decodeUnknownExit(SandboxStatusResponse);
const decodeWakeRequest = Schema.decodeUnknownExit(SandboxWakeRequest);
const decodeWakeResponse = Schema.decodeUnknownExit(SandboxWakeResponse);

const validRef = {
  providerKind: "daytona_v2",
  providerInstanceId: "org_acme_project",
  externalId: "sbx_01",
} as const;

const validCapabilities = {
  supportsPause: true,
  supportsResume: true,
  supportsPersistentStorage: true,
  supportsPrivateNetworking: true,
} as const;

describe("sandbox contracts", () => {
  it("decodes scoped provider references and rejects blank or unknown provider fields", () => {
    const decoded = decodeRef({
      providerKind: "daytona_v2",
      providerInstanceId: "  org_acme  ",
      externalId: "  sbx_01  ",
    });
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") {
      expect(decoded.value).toEqual({
        providerKind: "daytona_v2",
        providerInstanceId: "org_acme",
        externalId: "sbx_01",
      });
    }

    expect(decodeRef({ ...validRef, providerKind: "unknown_provider" })._tag).toBe("Failure");
    expect(decodeRef({ ...validRef, providerInstanceId: "   " })._tag).toBe("Failure");
    expect(decodeRef({ ...validRef, externalId: "" })._tag).toBe("Failure");
  });

  it("validates create requests with optional mounts, region, and positive idle timeouts", () => {
    const valid = decodeCreateRequest({
      environmentId: "env_sandbox_1",
      providerKind: "daytona_v2",
      providerInstanceId: "org_acme_project",
      region: "us-east-ash-1",
      persistent: true,
      idleTimeoutSeconds: 300,
      storageMounts: [{ mountPath: "/mnt/plana" }],
      env: { T3_HOST: "127.0.0.1" },
      labels: { org: "acme" },
    });
    expect(valid._tag).toBe("Success");

    expect(
      decodeCreateRequest({
        environmentId: "env_sandbox_1",
        providerKind: "daytona_v2",
        providerInstanceId: "org_acme_project",
        idleTimeoutSeconds: 0,
      })._tag,
    ).toBe("Failure");

    expect(
      decodeCreateRequest({
        environmentId: "   ",
        providerKind: "daytona_v2",
        providerInstanceId: "org_acme_project",
      })._tag,
    ).toBe("Failure");
  });

  it("validates create, status, and wake payloads", () => {
    expect(
      decodeCreateResponse({
        environmentId: "env_sandbox_1",
        ref: validRef,
        state: "creating",
        capabilities: validCapabilities,
        createdAt: "2026-12-03T12:00:00.000Z",
        region: "us-east-ash-1",
      })._tag,
    ).toBe("Success");

    expect(
      decodeStatusResponse({
        environmentId: "env_sandbox_1",
        ref: validRef,
        state: "paused",
        capabilities: validCapabilities,
        updatedAt: "2026-12-03T12:05:00.000Z",
      })._tag,
    ).toBe("Success");

    expect(
      decodeStatusResponse({
        environmentId: "env_sandbox_1",
        ref: validRef,
        state: "hibernating",
        capabilities: validCapabilities,
        updatedAt: "2026-12-03T12:05:00.000Z",
      })._tag,
    ).toBe("Failure");

    expect(
      decodeWakeRequest({
        environmentId: "env_sandbox_1",
        ref: validRef,
        timeoutMs: 5_000,
      })._tag,
    ).toBe("Success");

    expect(
      decodeWakeRequest({
        environmentId: "env_sandbox_1",
        ref: validRef,
        timeoutMs: -1,
      })._tag,
    ).toBe("Failure");

    expect(
      decodeWakeResponse({
        environmentId: "env_sandbox_1",
        ref: validRef,
        state: "running",
        outcome: "woken",
        wokeAt: "2026-12-03T12:06:00.000Z",
      })._tag,
    ).toBe("Success");
  });
});
