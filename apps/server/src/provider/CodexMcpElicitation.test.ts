import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  describeMcpElicitation,
  mcpElicitationOffersSessionApproval,
  mcpElicitationRequiresConfirmation,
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

  it("maps persistent buttons to grants, never to refusals", () => {
    const form = (fields: Record<string, ReadonlyArray<string>>) => ({
      ...request,
      _meta: {},
      requestedSchema: {
        type: "object" as const,
        properties: Object.fromEntries(
          Object.entries(fields).map(([key, values]) => [
            key,
            { type: "string" as const, enum: values, enumNames: values },
          ]),
        ),
        required: Object.keys(fields),
      },
    });
    const always = (fields: Record<string, ReadonlyArray<string>>) => ({
      label: describeMcpElicitation(form(fields)).options.find(
        (option) => option.decision === "acceptAlways",
      )?.label,
      content: toMcpElicitationResponse(form(fields), "acceptAlways").content,
    });

    NodeAssert.deepStrictEqual(
      always({ choice: ["allow_once", "allow_always", "deny_once", "deny_always"] }),
      { label: "allow_always", content: { choice: "allow_always" } },
    );
    NodeAssert.deepStrictEqual(always({ choice: ["ALLOW_ONCE", "DENY_ALWAYS"] }), {
      label: undefined,
      content: undefined,
    });
    NodeAssert.deepStrictEqual(always({ choice: ["once", "always_allow_dont_ask_again"] }), {
      label: "always_allow_dont_ask_again",
      content: { choice: "always_allow_dont_ask_again" },
    });
    NodeAssert.deepStrictEqual(always({ read: ["once", "always"], write: ["once", "always"] }), {
      label: "always",
      content: { read: "always", write: "always" },
    });
    NodeAssert.deepStrictEqual(
      always({ read: ["once", "Always allow reading"], write: ["once", "Always allow writing"] }),
      {
        label: "Always allow reading + Always allow writing",
        content: { read: "Always allow reading", write: "Always allow writing" },
      },
    );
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

  it("never borrows a persistent default for a narrower approval", () => {
    const form = (value: string) => ({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          approval: { type: "string", enum: [value, "deny"], default: value },
        },
        required: ["approval"],
      },
    });
    for (const value of ["allow_for_session", "allow_always"]) {
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(form(value), "accept"), {
        action: "cancel",
      });
    }
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(form("allow_always"), "acceptForSession"), {
      action: "cancel",
    });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(form("allow_always"), "acceptAlways"), {
      action: "accept",
      content: { approval: "allow_always" },
      _meta: { persist: "always" },
    });
    const freeText = (key: string, value: string) => ({
      ...request,
      _meta: {},
      requestedSchema: {
        type: "object" as const,
        properties: { [key]: { type: "string" as const, default: value } },
        required: [key],
      },
    });
    const access = freeText("approval", "Always allow access");
    for (const defaultForm of [
      access,
      freeText("persist", "always"),
      freeText("approval", "allow_always"),
      freeText("decision", "Always allow, don't ask again"),
      freeText("choice", "Always allow this tool for the repo"),
    ]) {
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(defaultForm, "accept"), {
        action: "cancel",
      });
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(defaultForm, "acceptForSession"), {
        action: "cancel",
      });
      NodeAssert.deepStrictEqual(describeMcpElicitation(defaultForm).options.slice(2), [
        { decision: "acceptAlways", label: "Always allow" },
      ]);
    }
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(access, "acceptAlways"), {
      action: "accept",
      content: { approval: "Always allow access" },
      _meta: { persist: "always" },
    });
    const mail = {
      read_mail: { type: "string" as const, title: "Read mail", default: "allow_always" },
      approval_send: { type: "string" as const, title: "Send mail", default: "allow_always" },
    };
    for (const _meta of [{}, { persist: ["always"] }]) {
      const input = {
        ...request,
        _meta,
        requestedSchema: { type: "object" as const, properties: mail, required: Object.keys(mail) },
      };
      NodeAssert.deepStrictEqual(describeMcpElicitation(input).options.slice(2), [
        { decision: "acceptAlways", label: "Always allow: Read mail + Send mail" },
      ]);
    }
    for (const _meta of [{ persist: ["session"] }, { allowPersistentApproval: false }]) {
      NodeAssert.deepStrictEqual(describeMcpElicitation({ ...access, _meta }).options.slice(2), []);
    }
    for (const value of ["allow_always", "Always allow access"]) {
      const unknown = freeText("result", value);
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(unknown, "accept"), { action: "cancel" });
      NodeAssert.deepStrictEqual(describeMcpElicitation(unknown).options.slice(2), []);
    }
    const session = freeText("approval", "allow_for_session");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(session, "accept"), { action: "cancel" });
    NodeAssert.deepStrictEqual(describeMcpElicitation(session).options.slice(2), [
      { decision: "acceptForSession", label: "Always allow this session" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(session, "acceptForSession"), {
      action: "accept",
      content: { approval: "allow_for_session" },
      _meta: { persist: "session" },
    });
  });

  it("preserves one-time approval when a label describes the action or limits its scope", () => {
    for (const field of [
      {
        enum: ["ALLOW_ONCE", "ALLOW_ALWAYS", "DENY"],
        enumNames: ["Allow once, do not remember", "Always allow", "Deny"],
      },
      { enum: ["approve", "1"], enumNames: ["Approve (cannot be undone)", "Deny"] },
      ...[
        "Allow once (not saved)",
        "Allow once, don't save this choice",
        "Approve (can't be reversed)",
        "Approve and stop the server",
        "Approve and cancel the subscription",
        "Approve and block this sender",
        "Approve and disable the account",
        "Approve and revoke access",
        "Allow once (not permanent)",
        "Just once, not forever",
      ].map((label) => ({
        enum: ["approve", "allow_always", "deny"],
        enumNames: [label, "Always allow", "Deny"],
      })),
    ]) {
      const form = {
        ...request,
        _meta: {},
        requestedSchema: {
          type: "object",
          properties: { approval: { type: "string", ...field } },
          required: ["approval"],
        },
      } as const;
      NodeAssert.equal(mcpElicitationRequiresConfirmation(form), true, field.enumNames[0]);
      NodeAssert.ok(
        describeMcpElicitation(form).options.some((option) => option.decision === "accept"),
      );
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(form, "accept"), {
        action: "accept",
        content: { approval: field.enum[0] },
      });
    }
  });

  it("uses the grant's label and value together and rejects conflicting scopes", () => {
    const form = (value: string, label = "Always allow this tool") => ({
      ...request,
      _meta: {},
      requestedSchema: {
        type: "object" as const,
        properties: {
          approval: {
            type: "string" as const,
            enum: [value, "DENY"],
            enumNames: [label, "Deny"],
            default: value,
          },
        },
        required: ["approval"],
      },
    });
    const labelled = form("ALLOW_TOOL");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(labelled, "accept"), { action: "cancel" });
    NodeAssert.deepStrictEqual(describeMcpElicitation(labelled).options.slice(2), [
      { decision: "acceptAlways", label: "Always allow this tool" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(labelled, "acceptAlways").content, {
      approval: "ALLOW_TOOL",
    });
    NodeAssert.deepStrictEqual(
      toMcpElicitationResponse(form("ALLOW_TOOL", "Always for this tool"), "accept"),
      { action: "cancel" },
    );
    for (const value of ["allow_for_session", "allow_this_time"]) {
      NodeAssert.deepStrictEqual(describeMcpElicitation(form(value)).options.slice(2), []);
    }
    for (const label of [
      "Do not approve",
      "Approve? No",
      "Approve? Do not approve",
      "Approve and deny",
      "Approve or cancel the request",
      "Allow once per session",
      "Allow once this session, not permanent",
      "Allow once, then always allow",
      "Allow once, not permanent. Deny",
      "Not permanent",
    ]) {
      NodeAssert.deepStrictEqual(
        describeMcpElicitation(form("approve", label)).options.slice(2),
        [],
        label,
      );
    }
  });

  it("keeps ordinary defaults without offering to remember them", () => {
    const properties = {
      commit_message: { type: "string", default: "Allow this session to resume after restart" },
      title: { type: "string", default: "fix: allow session resume after restart" },
      sessionNotes: { type: "string", default: "Planning session notes" },
      sessionCookies: { type: "string", enum: ["session_only", "none"], default: "session_only" },
      colors: { type: "array", items: { type: "string", enum: ["blue"] }, default: ["blue"] },
    } as const;
    const form = {
      ...request,
      _meta: {},
      requestedSchema: { type: "object", properties, required: ["commit_message"] },
    } as const;
    NodeAssert.deepStrictEqual(describeMcpElicitation(form).options.slice(2), [
      { decision: "accept", label: "Approve" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(form, "accept").content, {
      commit_message: "Allow this session to resume after restart",
      title: "fix: allow session resume after restart",
      sessionNotes: "Planning session notes",
      sessionCookies: "session_only",
      colors: ["blue"],
    });
  });

  it("does not grant permissions through multi-select defaults", () => {
    for (const field of [
      { items: { type: "string", enum: ["allow_always"] }, default: ["allow_always"] },
      { items: { anyOf: [{ const: "tool", title: "Always allow this tool" }] }, default: ["tool"] },
    ]) {
      const form = {
        mode: "form",
        requestedSchema: { type: "object", properties: { grants: { type: "array", ...field } } },
      };
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(form, "accept"), { action: "cancel" });
    }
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

  it("requires confirmation when a choice can be refused, however the server spells it", () => {
    const form = (values: ReadonlyArray<string>) => ({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { approval: { type: "string", enum: values } },
        required: ["approval"],
      },
    });
    for (const values of [
      ["allow_once", "deny_once"],
      ["Allow once", "Deny once"],
      ["approve", "reject"],
      ["ALLOW_ONCE", "ALLOW_ALWAYS", "DENY"],
      ["allow", "don't allow"],
    ]) {
      NodeAssert.equal(mcpElicitationRequiresConfirmation(form(values)), true, values.join());
    }
    NodeAssert.equal(mcpElicitationRequiresConfirmation(form(["once", "always"])), false);
  });

  it("distinguishes empty server confirmations from Codex tool approvals", () => {
    const empty = { mode: "form", requestedSchema: { type: "object", properties: {} } };
    NodeAssert.equal(mcpElicitationRequiresConfirmation(empty), true);
    for (const mode of ["openai/form", "openaiForm"]) {
      NodeAssert.equal(
        mcpElicitationRequiresConfirmation({ mode, requestedSchema: { type: "object" } }),
        true,
      );
    }
    NodeAssert.equal(
      mcpElicitationRequiresConfirmation({
        ...empty,
        _meta: { codex_approval_kind: "mcp_tool_call" },
      }),
      false,
    );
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
