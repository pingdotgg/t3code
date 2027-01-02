import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  describeMcpElicitation,
  mcpElicitationOffersSessionApproval,
  mcpElicitationRoute,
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

  type FormRequest = Extract<
    EffectCodexSchema.McpServerElicitationRequestParams,
    { readonly mode: "form" }
  >;

  const form = (
    properties: FormRequest["requestedSchema"]["properties"],
    _meta: FormRequest["_meta"] = {},
    required = Object.keys(properties),
  ): FormRequest => ({
    ...request,
    _meta,
    requestedSchema: { type: "object", properties, required },
  });

  const route = (input: FormRequest) =>
    mcpElicitationRoute(
      input,
      toMcpElicitationResponse(input, "accept"),
      describeMcpElicitation(input).options,
    );

  const grants = (input: FormRequest) =>
    describeMcpElicitation(input).options.filter(
      (o) => o.decision !== "cancel" && o.decision !== "decline",
    );

  const choices = (...values: string[]) => ({
    type: "string" as const,
    enum: values,
    enumNames: values,
  });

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
    const input = form({
      choice: choices("allow_once", "allow_always_dont_ask_again", "deny_always"),
    });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(input, "acceptAlways").content, {
      choice: "allow_always_dont_ask_again",
    });
    NodeAssert.deepStrictEqual(grants(form({ choice: choices("ALLOW_ONCE", "DENY_ALWAYS") })), [
      { decision: "accept", label: "Approve" },
    ]);
    const shared = choices("once", "always");
    const both = form({ read: shared, write: shared });
    NodeAssert.equal(grants(both)[0]?.label, "always: read, write");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(both, "acceptAlways").content, {
      read: "always",
      write: "always",
    });
    const named = form({
      read: choices("once", "Always allow reading"),
      write: choices("once", "Always allow writing"),
    });
    NodeAssert.equal(grants(named)[0]?.label, "Always allow reading + Always allow writing");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(named, "acceptAlways").content, {
      read: "Always allow reading",
      write: "Always allow writing",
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

  it("guards persistent and multi-select defaults while preserving ordinary defaults", () => {
    const access = form({ approval: { type: "string", default: "Always allow access" } });
    for (const decision of ["accept", "acceptForSession"] as const) {
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(access, decision), { action: "cancel" });
    }
    NodeAssert.deepStrictEqual(grants(access), [
      { decision: "acceptAlways", label: "Always allow" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(access, "acceptAlways"), {
      action: "accept",
      content: { approval: "Always allow access" },
      _meta: { persist: "always" },
    });
    for (const _meta of [{ persist: ["session"] }, { allowPersistentApproval: false }]) {
      NodeAssert.deepStrictEqual(grants({ ...access, _meta }), []);
    }

    const mail: FormRequest["requestedSchema"]["properties"] = {
      read_mail: { type: "string", title: "Read mail", default: "allow_always" },
      approval_send: { type: "string", title: "Send mail", default: "allow_always" },
    };
    for (const _meta of [{}, { persist: ["always"] }]) {
      NodeAssert.deepStrictEqual(grants(form(mail, _meta)), [
        { decision: "acceptAlways", label: "Always allow: Read mail + Send mail" },
      ]);
    }

    const unknown = form({ result: { type: "string", default: "allow_always" } });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(unknown, "accept"), { action: "cancel" });
    NodeAssert.deepStrictEqual(grants(unknown), []);

    const session = form({ approval: { type: "string", default: "allow_for_session" } });
    NodeAssert.deepStrictEqual(grants(session), [
      { decision: "acceptForSession", label: "Always allow this session" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(session, "accept"), { action: "cancel" });

    const message = "Allow this session to resume after restart";
    const ordinary = form({
      commit_message: { type: "string", default: message },
      cookies: { type: "string", enum: ["session_only", "none"], default: "session_only" },
    });
    NodeAssert.equal(route(ordinary), "auto");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(ordinary, "accept").content, {
      commit_message: message,
      cookies: "session_only",
    });

    const withRefusals = form({
      approval: { type: "string", enum: ["once", "deny"] },
      notify: {
        type: "string",
        enum: ["yes", "no"],
        enumNames: ["Notify", "Do not notify"],
        default: "no",
      },
      alerts: { type: "array", items: { type: "string", enum: ["yes", "no"] }, default: ["no"] },
    });
    NodeAssert.equal(route(withRefusals), "confirm");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(withRefusals, "accept"), {
      action: "accept",
      content: { approval: "once", notify: "no", alerts: ["no"] },
    });
    const sessionOnly = form({
      approval: { type: "string", enum: ["allow_for_session", "deny"], default: "deny" },
    });
    NodeAssert.equal(route(sessionOnly), "confirm");
    NodeAssert.equal(mcpElicitationRoute(sessionOnly, { action: "cancel" }, []), "form");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(sessionOnly, "accept"), {
      action: "cancel",
    });

    for (const field of [
      { items: { type: "string" as const, enum: ["allow_always"] }, default: ["allow_always"] },
      { items: { anyOf: [{ const: "allow", title: "No" }] }, default: ["allow"] },
      { items: { anyOf: [{ const: "no", title: "Approve? No" }] }, default: ["no"] },
      { items: { anyOf: [{ const: "tool", title: "Always allow this tool" }] }, default: ["tool"] },
    ]) {
      const input = form({ grants: { type: "array", ...field } });
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(input, "accept"), { action: "cancel" });
    }
  });

  it("evaluates option values and labels together without dropping descriptive one-time choices", () => {
    const titled = (value: string, title: string, withDefault = false) =>
      form({
        approval: {
          type: "string",
          oneOf: [
            { const: value, title },
            { const: "DENY", title: "Deny" },
          ],
          ...(withDefault ? { default: value } : {}),
        },
      });

    for (const [value, label] of [
      ["ALLOW_ONCE", "Allow once, do not remember"],
      ["accept", "Block sender"],
      ["accept", "Revoke token (cannot be undone)"],
      ["approve", "Approve and stop the server"],
      ["approve", "Allow once (not permanent)"],
    ] as const) {
      const oneTime = titled(value, label);
      NodeAssert.equal(route(oneTime), "confirm", label);
      NodeAssert.deepStrictEqual(toMcpElicitationResponse(oneTime, "accept"), {
        action: "accept",
        content: { approval: value },
      });
    }

    const labelled = titled("ALLOW_TOOL", "Always allow this tool", true);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(labelled, "accept"), { action: "cancel" });
    NodeAssert.deepStrictEqual(grants(labelled), [
      { decision: "acceptAlways", label: "Always allow this tool" },
    ]);
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(labelled, "acceptAlways").content, {
      approval: "ALLOW_TOOL",
    });

    for (const [value, label] of [
      ["allow_for_session", "Always allow this tool"],
      ["allow_this_time", "Always allow this tool"],
      ["approve", "Do not approve"],
      ["approve", "Approve? No"],
      ["accept", "Revoke token? No"],
      ["accept", "Always block sender"],
      ["approve", "Allow once per session"],
    ] as const) {
      NodeAssert.deepStrictEqual(grants(titled(value, label, true)), [], `${value}:${label}`);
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

  it("requires confirmation for explicit refusals and non-Codex empty forms", () => {
    const refuse = { type: "string" as const, enum: ["yes", "no"], default: "no" };
    NodeAssert.equal(route(form({ confirm: refuse })), "form");
    NodeAssert.equal(
      route(form({ approval_choice: { type: "string", enum: ["send", "deny"], default: "deny" } })),
      "form",
    );
    NodeAssert.equal(route(form({ notify: refuse })), "auto");
    NodeAssert.equal(route(form({ confirm: { type: "boolean", default: false } })), "form");
    const flag = { type: "boolean", default: true } as const;
    for (const key of ["approval_choice", "confirmSend", "approved", "confirmed"]) {
      NodeAssert.equal(route(form({ [key]: flag })), "confirm", key);
    }
    const proceed = form({ proceed: { ...flag, title: "Approve sending this email?" } });
    NodeAssert.equal(route(proceed), "confirm");
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(proceed, "accept").content, {
      proceed: true,
    });
    NodeAssert.equal(route(form({ approval: choices("once", "always") })), "auto");
    NodeAssert.equal(route(form({ approval: choices("allow_once", "deny_once") })), "confirm");
    NodeAssert.equal(route(form({ choice: choices("send", "cancel") }, {}, [])), "form");
    const scopes = choices("allow_for_session", "allow_for_project", "deny");
    NodeAssert.equal(route(form({ approval: scopes })), "form");
    NodeAssert.equal(route(form({ approval: choices("session", "local", "persistent") })), "form");

    const empty = form({});
    NodeAssert.equal(route(empty), "confirm");
    NodeAssert.equal(
      mcpElicitationRoute(
        { mode: "openai/form", requestedSchema: { type: "object" } },
        { action: "accept", content: {} },
        [],
      ),
      "confirm",
    );
    NodeAssert.equal(route(form({}, { codex_approval_kind: "mcp_tool_call" })), "auto");
  });

  it("keeps the persistence checkbox on the card without treating consent as persistence", () => {
    const scope = { type: "boolean" as const, title: "Always allow" };
    const input = form({ always_allow: scope });
    NodeAssert.equal(route(input), "auto");
    NodeAssert.deepStrictEqual(
      grants(input).map((o) => o.decision),
      ["acceptAlways", "accept"],
    );
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(input, "accept").content, {
      always_allow: false,
    });
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(input, "acceptAlways"), {
      action: "accept",
      content: { always_allow: true },
      _meta: { persist: "always" },
    });
    NodeAssert.equal(
      route(form({ always_allow: scope, approval: { type: "string", enum: ["once", "deny"] } })),
      "confirm",
    );
    NodeAssert.equal(
      route(form({ confirm: { ...scope, title: "Confirm permanent deletion", default: true } })),
      "form",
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
