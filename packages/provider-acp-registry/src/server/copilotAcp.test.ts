import type * as AcpSchema from "effect-acp/compat";
import type { AcpRuntimePolicy } from "@t3tools/provider-acp/server/clientPolicy";
import { describe, expect, it } from "vite-plus/test";

import {
  copilotApprovalOptions,
  copilotClientCapabilitiesMeta,
  copilotPermissionDisposition,
  isCopilotReadOnlyShellPermission,
} from "./copilotAcp.ts";

const READ_ONLY_OPTIONS: ReadonlyArray<AcpSchema.PermissionOption> = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "reject_once", kind: "reject_once", name: "Deny" },
];

const STANDARD_OPTIONS: ReadonlyArray<AcpSchema.PermissionOption> = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject_once", kind: "reject_once", name: "Deny" },
];

function permissionRequest(input?: {
  readonly kind?: AcpSchema.ToolKind | null | undefined;
  readonly options?: ReadonlyArray<AcpSchema.PermissionOption>;
  readonly _meta?: AcpSchema.RequestPermissionRequest["_meta"];
}): AcpSchema.RequestPermissionRequest {
  const toolCall: AcpSchema.ToolCallUpdate = {
    toolCallId: "call-1",
    title: "pwd",
    ...(input?.kind === undefined ? { kind: "execute" } : { kind: input.kind }),
  };
  return {
    sessionId: "copilot-session",
    toolCall,
    options: [...(input?.options ?? READ_ONLY_OPTIONS)],
    ...(input?._meta === undefined ? {} : { _meta: input._meta }),
  };
}

const READ_ONLY_META = { "github.com/copilot": { readOnly: true } };

describe("copilotAcp permission handling", () => {
  it("does not opt into initialize-level approveReadOnlyShellCommands", () => {
    expect(copilotClientCapabilitiesMeta["github.com/copilot"]).not.toHaveProperty(
      "approveReadOnlyShellCommands",
    );
  });

  it("identifies read-only shell permission requests only for execute + literal true", () => {
    expect(isCopilotReadOnlyShellPermission(permissionRequest({ _meta: READ_ONLY_META }))).toBe(
      true,
    );
    expect(isCopilotReadOnlyShellPermission(permissionRequest())).toBe(false);
    expect(isCopilotReadOnlyShellPermission(permissionRequest({ _meta: null }))).toBe(false);
    expect(
      isCopilotReadOnlyShellPermission(
        permissionRequest({ _meta: { "github.com/copilot": { readOnly: false } } }),
      ),
    ).toBe(false);
    expect(
      isCopilotReadOnlyShellPermission(
        permissionRequest({ _meta: { "github.com/copilot": { readOnly: "true" } } }),
      ),
    ).toBe(false);
    expect(
      isCopilotReadOnlyShellPermission(permissionRequest({ kind: "edit", _meta: READ_ONLY_META })),
    ).toBe(false);
    expect(
      isCopilotReadOnlyShellPermission(permissionRequest({ kind: null, _meta: READ_ONLY_META })),
    ).toBe(false);
  });

  it("evaluates read-only shell requests across runtime modes, approvalPolicy, and sandboxPolicy", () => {
    const cwd = "/workspace";
    const readOnlyShell = permissionRequest({ _meta: READ_ONLY_META });
    const mutatingShell = permissionRequest({ options: STANDARD_OPTIONS });

    const matrix: ReadonlyArray<
      readonly [string, AcpRuntimePolicy, "allow" | "ask" | "deny", "allow" | "ask" | "deny"]
    > = [
      ["approval-required", { runtimeMode: "approval-required", cwd }, "ask", "ask"],
      ["auto-accept-edits", { runtimeMode: "auto-accept-edits", cwd }, "allow", "ask"],
      ["auto", { runtimeMode: "auto", cwd }, "allow", "allow"],
      ["full-access", { runtimeMode: "full-access", cwd }, "allow", "allow"],
      [
        "explicit on-request approvalPolicy",
        { runtimeMode: "auto-accept-edits", cwd, approvalPolicy: "on-request" },
        "ask",
        "ask",
      ],
      [
        "approval-required with approvalPolicy never",
        { runtimeMode: "approval-required", cwd, approvalPolicy: "never" },
        "allow",
        "deny",
      ],
      [
        "readOnly sandbox with approvalPolicy never",
        {
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        },
        "allow",
        "deny",
      ],
      [
        "workspaceWrite sandbox with approvalPolicy never",
        {
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "workspaceWrite" },
        },
        "allow",
        "deny",
      ],
      [
        "unknown sandbox fails closed",
        {
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "unknownSandbox" },
        },
        "deny",
        "deny",
      ],
    ];

    for (const [label, policy, expectedReadOnly, expectedMutating] of matrix) {
      expect(copilotPermissionDisposition(policy, readOnlyShell), `${label} (read-only)`).toBe(
        expectedReadOnly,
      );
      expect(copilotPermissionDisposition(policy, mutatingShell), `${label} (mutating)`).toBe(
        expectedMutating,
      );
    }
  });

  it("does not elevate non-execute or always-only tagged requests", () => {
    const autoAccept: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd: "/workspace" };
    const readOnlySandbox: AcpRuntimePolicy = {
      runtimeMode: "full-access",
      cwd: "/workspace",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    };

    const taggedEdit = permissionRequest({ kind: "edit", _meta: READ_ONLY_META });
    expect(copilotPermissionDisposition(autoAccept, taggedEdit)).toBe("ask");
    expect(copilotPermissionDisposition(readOnlySandbox, taggedEdit)).toBe("deny");

    const alwaysOnlyReadOnly = permissionRequest({
      _meta: READ_ONLY_META,
      options: [
        { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
      ],
    });
    expect(copilotPermissionDisposition(autoAccept, alwaysOnlyReadOnly)).toBe("ask");
    expect(copilotPermissionDisposition(readOnlySandbox, alwaysOnlyReadOnly)).toBe("deny");
  });

  it("derives accurate approval options without regressing standard three-choice cards", () => {
    expect(
      copilotApprovalOptions(permissionRequest({ options: STANDARD_OPTIONS })),
    ).toBeUndefined();

    expect(copilotApprovalOptions(permissionRequest({ options: READ_ONLY_OPTIONS }))).toEqual([
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);

    expect(
      copilotApprovalOptions(
        permissionRequest({
          options: [
            { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
            { optionId: "reject_once", kind: "reject_once", name: "Deny" },
          ],
        }),
      ),
    ).toEqual([
      { decision: "acceptForSession", label: "Always allow" },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);

    // Match selectPermissionOptionId, which treats whitespace-only optionIds as answerable.
    expect(
      copilotApprovalOptions(
        permissionRequest({
          options: [{ optionId: " ", kind: "allow_once", name: "Allow once" }],
        }),
      ),
    ).toEqual([
      { decision: "accept", label: "Allow once" },
      { decision: "cancel", label: "Cancel" },
    ]);

    expect(
      copilotApprovalOptions(
        permissionRequest({
          options: [{ optionId: "reject_always", kind: "reject_always", name: "Always deny" }],
        }),
      ),
    ).toEqual([{ decision: "cancel", label: "Cancel" }]);
  });
});
