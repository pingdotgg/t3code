import { expect, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Tool } from "effect/ai";
import { assertFileSyncClient, toolkit } from "./ProjectFileSyncMcp.ts";

it("advertises parameters with the object root MCP requires", () => {
  expect(Tool.getJsonSchema(toolkit.tools.t3_project_file_sync)).toMatchObject({ type: "object" });
});

it.effect("requires an enabled full-access link and honors narrowed modes", () =>
  Effect.gen(function* () {
    for (const access of [
      "read-only",
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] satisfies AuthMcpClientAccess[]) {
      const client = { sessionId: "peer", label: "Peer", linked: true, access };
      const result = yield* Effect.result(
        assertFileSyncClient({ client, linkedEnvironments: true }),
      );
      expect(result._tag).toBe(access === "full-access" ? "Success" : "Failure");
    }
    const client = {
      sessionId: "peer",
      label: "Peer",
      linked: true,
      access: "full-access" as const,
    };
    for (const scope of [
      { client: undefined },
      { client: { ...client, linked: false } },
      { client, linkedEnvironments: false },
      {
        client: {
          ...client,
          narrowedTo: {
            runtimeMode: "approval-required" as const,
            interactionMode: "default" as const,
          },
        },
      },
      {
        client: {
          ...client,
          narrowedTo: { runtimeMode: "full-access" as const, interactionMode: "plan" as const },
        },
      },
    ]) {
      expect((yield* Effect.result(assertFileSyncClient(scope)))._tag).toBe("Failure");
    }
  }),
);
