import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentScope,
  AuthKinChatScope,
  AuthKinTasksScope,
  AuthStandardClientScopes,
  sessionGrantsScope,
  sessionIsChatOnly,
} from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { KinCacheDailyInput } from "./kinHostCare.ts";
import { KinBankSenderRpcs } from "./kinBankSenders.ts";
import { KIN_RPC_AGGREGATES, KIN_RPC_SCOPES, kinAccessAllows, kinRpcAccess } from "./kinRpcs.ts";

it("calls a session chat-only when it reaches Kin chats and none of the coding app", () => {
  const granted = (permissions: ReadonlyArray<AuthEnvironmentScope>) => ({
    authenticated: true,
    permissions,
    auth: { serverUpdateScope: "environment:maintain" },
  });
  expect(sessionIsChatOnly(granted(["kin:chat"]))).toBe(true);
  expect(sessionIsChatOnly(granted(["kin:chat", "orchestration:read"]))).toBe(false);
  // An owner's standard session reaches chat through its other grants, never as chat-only.
  expect(sessionIsChatOnly(granted([...AuthStandardClientScopes]))).toBe(false);
  expect(sessionIsChatOnly(granted([]))).toBe(false);
  expect(sessionIsChatOnly({ ...granted(["kin:chat"]), authenticated: false })).toBe(false);
});

it.each(KinBankSenderRpcs)(
  "guards $._tag for owners and co-owners with the Kin chat grant",
  ({ _tag }) => {
    expect(clientRpcRequiredScopes(_tag, undefined)).toEqual([AuthKinChatScope]);
    expect(kinRpcAccess(_tag)).toBe("owner_level");
  },
);

it("requires the person scope for kin.work.looked even in the kin-work aggregate", () => {
  const method = "kin.work.looked";
  expect(kinRpcAccess(method)).toBe("person");
  expect(KIN_RPC_AGGREGATES[method]).toBe("kin-work");
  const scope = KIN_RPC_SCOPES[method];
  expect(scope).toBe(AuthKinChatScope);
  expect(sessionGrantsScope({ authenticated: true, scopes: [AuthKinTasksScope] }, scope)).toBe(
    false,
  );
});

const billSenderRpcs = ["list", "approve", "decline", "remove", "add", "readSince"] as const;
it.each(billSenderRpcs)("guards billing sender %s for owners and co-owners", (method) => {
  const tag = `kin.billSenders.${method}`;
  expect(clientRpcRequiredScopes(tag, undefined)).toEqual([AuthKinChatScope]);
  expect(kinRpcAccess(tag as Parameters<typeof kinRpcAccess>[0])).toBe("owner_level");
});

it("requires the Usage grant and the owner level for daily cache figures, with a real local date", () => {
  const tag = "kin.host.cacheDaily";
  expect(clientRpcRequiredScopes(tag, {})).toEqual([AuthDiagnosticsReadScope]);
  expect(kinRpcAccess(tag)).toBe("owner_level");
  const accepts = Schema.is(KinCacheDailyInput);
  expect(accepts({})).toBe(true);
  expect(accepts({ localDate: "2028-02-29" })).toBe(true);
  for (const localDate of ["2026-02-29", "2026-02-30", "2026-13-01", "2026-11-28T00:00:00Z", null])
    expect(accepts({ localDate })).toBe(false);
});

it.each(["kin.memory.readRules", "kin.memory.saveRules"])(
  "requires the chat scope and the owner level for %s",
  (tag) => {
    expect(clientRpcRequiredScopes(tag, {})).toEqual([AuthKinChatScope]);
    const access = kinRpcAccess(tag);
    expect(access).toBe("owner_level");
    if (access === undefined) throw new Error("Missing rules access entry");
    expect(kinAccessAllows("owner", access)).toBe(true);
    expect(kinAccessAllows("co_owner", access)).toBe(true);
    expect(kinAccessAllows("member", access)).toBe(false);
    expect(kinAccessAllows(null, access)).toBe(false);
    expect(
      sessionGrantsScope({ authenticated: true, scopes: [AuthKinTasksScope] }, AuthKinChatScope),
    ).toBe(false);
  },
);

it.each(["kin.files.emptyTrash", "kin.files.setAudience", "kin.files.label", "kin.files.check"])(
  "requires the chat scope and the owner level for %s, never a tasks key",
  (tag) => {
    expect(clientRpcRequiredScopes(tag, {})).toEqual([AuthKinChatScope]);
    const access = kinRpcAccess(tag);
    expect(access).toBe("owner_level");
    if (access === undefined) throw new Error("Missing Files access entry");
    expect(kinAccessAllows("member", access)).toBe(false);
    expect(kinAccessAllows(null, access)).toBe(false);
    expect(KIN_RPC_AGGREGATES[tag as keyof typeof KIN_RPC_AGGREGATES]).toBe("kin-files");
  },
);
