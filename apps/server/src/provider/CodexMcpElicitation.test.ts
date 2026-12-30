import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  describeMcpElicitation,
  mcpElicitationOffersSessionApproval,
  toMcpElicitationResponse,
} from "./CodexMcpElicitation.ts";

describe("Codex MCP elicitation approvals", () => {
  const request = {
    mode: "form",
    message: "Allow ChatGPT to use Safari?",
    serverName: "computer-use",
    threadId: "provider-thread-1",
    turnId: "turn-1",
    _meta: {
      app_name: "Safari",
      persist: ["session", "always"],
    },
    requestedSchema: {
      type: "object",
      properties: {
        approval: {
          type: "string",
          oneOf: [
            { const: "once", title: "Allow once" },
            { const: "session", title: "Allow for this session" },
            { const: "always", title: "Always allow Safari" },
          ],
        },
      },
      required: ["approval"],
    },
  } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

  it("preserves the app name and advertised persistence choices", () => {
    NodeAssert.deepStrictEqual(describeMcpElicitation(request), {
      appName: "Safari",
      options: [
        { decision: "cancel", label: "Cancel" },
        { decision: "decline", label: "Decline" },
        { decision: "acceptForSession", label: "Allow for this session" },
        { decision: "acceptAlways", label: "Always allow Safari" },
        { decision: "accept", label: "Approve" },
      ],
    });
  });

  it("returns the accepted form option to Codex", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "accept"), {
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("returns session-scoped approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptForSession"), {
      action: "accept",
      _meta: { persist: "session" },
      content: { approval: "session" },
    });
  });

  // regression: #8058 show Codex app access approval prompts
  it("returns persistent approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptAlways"), {
      action: "accept",
      _meta: { persist: "always" },
      content: { approval: "always" },
    });
  });

  it("declines required form fields that an approval prompt cannot collect", () => {
    const inputRequest = {
      ...request,
      requestedSchema: {
        type: "object",
        properties: {
          email: { type: "string", format: "email" },
        },
        required: ["email"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(inputRequest, "accept"), {
      action: "cancel",
    });
  });

  it("offers a session grant only for an approving session choice", () => {
    const form = (values: ReadonlyArray<string>) => ({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { approval: { type: "string", enum: values } },
      },
    });
    NodeAssert.equal(mcpElicitationOffersSessionApproval(form(["once", "session"])), true);
    NodeAssert.equal(mcpElicitationOffersSessionApproval(form(["allow_for_this_session"])), true);
    NodeAssert.equal(mcpElicitationOffersSessionApproval(form(["unblock_for_session"])), true);
    for (const denial of [
      "deny_for_session",
      "denyForSession",
      "disallowed_for_session",
      "declined_for_session",
      "refused_for_session",
      "rejected_for_session",
      "cancel_for_session",
      "dont_allow_for_session",
      "don't_allow_for_session",
      "don\u2019t_allow_for_session",
      "dont_allow_session",
      "never_allow_for_session",
      "block_for_session",
      "abort_for_session",
    ]) {
      NodeAssert.equal(mcpElicitationOffersSessionApproval(form(["once", denial])), false);
    }
    NodeAssert.equal(mcpElicitationOffersSessionApproval(form(["once"])), false);
  });

  it("ticks a consent box only when a person approved", () => {
    const consent = (key: string, extra: object = {}) =>
      ({
        ...request,
        _meta: {},
        requestedSchema: {
          type: "object",
          properties: {
            [key]: { type: "boolean", title: "Approve this call", default: false },
            ...extra,
          },
          required: [key],
        },
      }) satisfies EffectCodexSchema.McpServerElicitationRequestParams;
    const byPerson = { byPerson: true };

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(consent("approve"), "accept", byPerson), {
      action: "accept",
      content: { approve: true },
    });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(consent("approve"), "decline", byPerson), {
      action: "decline",
    });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(consent("approve"), "accept"), {
      action: "accept",
      content: { approve: false },
    });
    // The card shows neither of these, so approving must not switch them on.
    NodeAssert.deepStrictEqual(
      toMcpElicitationResponse(consent("deleteBackups"), "accept", byPerson),
      { action: "accept", content: { deleteBackups: false } },
    );
    NodeAssert.deepStrictEqual(
      toMcpElicitationResponse(
        consent("approve", { force: { type: "boolean", default: false } }),
        "accept",
        byPerson,
      ),
      { action: "accept", content: { approve: false, force: false } },
    );
    // A lone "remember" box is for the "Always allow" choice, not for a one-time approval.
    const remembered = consent("approve");
    remembered.requestedSchema.properties["approve"] = {
      type: "boolean",
      title: "Always allow",
      default: false,
    };
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(remembered, "accept", byPerson), {
      action: "accept",
      content: { approve: false },
    });
  });

  it("does not approve URL elicitations without opening their requested URL", () => {
    const urlRequest = {
      mode: "url",
      message: "Finish signing in to continue.",
      serverName: "computer-use",
      threadId: "provider-thread-1",
      turnId: "turn-1",
      elicitationId: "sign-in-1",
      url: "https://example.com/authorize",
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(urlRequest, "accept"), {
      action: "cancel",
    });
  });
});
