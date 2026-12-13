// oxlint-disable effecttsgo/node-builtin-import -- builds platform-native absolute paths for the policy cases
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ExecutionResourceId,
  ProjectId,
  RepositoryStoreId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodePath from "node:path";

import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
  makeAcpClientPolicyGrants,
  type AcpRuntimePolicy,
} from "./clientPolicy.ts";

function workspaceRevision(input: {
  readonly primary: string;
  readonly bound: string;
  readonly boundAccessIntent?: "write" | "read_only";
}): ThreadWorkspaceRevision {
  const resource = (name: string, checkoutRoot: string) => ({
    id: ExecutionResourceId.make(`resource:${name}`),
    storeId: RepositoryStoreId.make(`store:${name}`),
    name,
    checkoutRoot,
    ownership: "managed" as const,
    generation: 1,
    identity: {
      checkoutRoot,
      gitDir: `${checkoutRoot}/.git`,
      commonDir: `${checkoutRoot}/.git`,
      gitDirIdentity: `inode:${name}`,
      commonDirIdentity: `common-inode:${name}`,
    },
  });
  const binding = (name: string, executionPath: string, accessIntent: "write" | "read_only") => ({
    rootId: WorkspaceRootId.make(name),
    alias: name,
    description: name,
    accessIntent,
    resourceId: ExecutionResourceId.make(`resource:${name}`),
    relativeSubpath: "",
    sourcePathAtBind: executionPath,
    executionPath,
    launchBaseRef: "main",
    launchBaseCommit: "abc123",
    launchBranch: "main",
  });
  return {
    id: WorkspaceRevisionId.make("workspace:client-policy"),
    projectId: ProjectId.make("project:client-policy"),
    sourceProjectVersion: 1,
    previousRevisionId: null,
    primaryRootId: WorkspaceRootId.make("primary"),
    mode: "existing",
    createdAt: "2026-10-28T00:00:00Z",
    resources: [resource("primary", input.primary), resource("bound", input.bound)],
    bindings: [
      binding("primary", input.primary, "write"),
      binding("bound", input.bound, input.boundAccessIntent ?? "write"),
    ],
  };
}

function permissionRequest(
  kind: EffectAcpSchema.RequestPermissionRequest["toolCall"]["kind"],
  locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    options: [],
    sessionId: "permission-session",
    toolCall: {
      ...(kind === undefined ? {} : { kind }),
      ...(locations === undefined ? {} : { locations }),
      toolCallId: "permission-tool-call",
    },
  };
}

describe("acpPermissionDisposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-permission-workspace");
  const writableRoot = NodePath.resolve(process.cwd(), "acp-additional-writable-root");
  const policy: AcpRuntimePolicy = {
    runtimeMode: "full-access",
    cwd,
    approvalPolicy: "never",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [writableRoot],
      networkAccess: false,
    },
  };

  it("auto-allows mutations only when every location is in cwd or an additional writable root", () => {
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("edit", [{ path: "src/index.ts" }])),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("delete", [{ path: NodePath.join(writableRoot, "generated.ts") }]),
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("move", [
          { path: NodePath.join(cwd, "from.ts") },
          { path: NodePath.join(writableRoot, "to.ts") },
        ]),
      ),
      "allow",
    );
    // A multi-folder thread's other folders are writable roots too.
    const tracked: AcpRuntimePolicy = {
      ...policy,
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
      workspaceFolders: { extraRoots: [writableRoot] },
    };
    const edit = (path: string) =>
      acpPermissionDisposition(tracked, permissionRequest("edit", [{ path }]));
    assert.equal(edit(NodePath.join(writableRoot, "generated.ts")), "allow");
    assert.equal(edit(NodePath.resolve(process.cwd(), "untracked-folder", "file.ts")), "deny");
  });

  it("auto-accept-edits approves file changes inside the thread's folders and asks for the rest", () => {
    const autoAcceptEdits: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd };
    const outside = NodePath.resolve(process.cwd(), "outside-acp-permission-workspace", "file.ts");
    for (const kind of ["edit", "delete", "move"] as const) {
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind, [{ path: "src/a.ts" }])),
        "allow",
      );
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind, [{ path: outside }])),
        "ask",
      );
      assert.equal(
        acpPermissionDisposition(
          autoAcceptEdits,
          permissionRequest(kind, [{ path: NodePath.join(cwd, "inside.ts") }, { path: outside }]),
        ),
        "ask",
      );
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind, [{ path: "../up.ts" }])),
        "ask",
      );
      // Without a location there is no folder to check, so the user decides.
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "ask");
    }
    // A multi-folder thread's other folders count as its own.
    assert.equal(
      acpPermissionDisposition(
        { ...autoAcceptEdits, workspaceFolders: { extraRoots: [writableRoot] } },
        permissionRequest("edit", [{ path: NodePath.join(writableRoot, "generated.ts") }]),
      ),
      "allow",
    );
    for (const kind of ["execute", "fetch", "other"] as const) {
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "ask");
    }
    assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest("read")), "allow");
    for (const kind of [undefined, "edit", "read"] as const) {
      const commandSubjectRequest: EffectAcpSchema.RequestPermissionRequest = {
        ...permissionRequest(kind, [{ path: "src/a.ts" }]),
        subject: { type: "command", command: "rm -rf /tmp/probe", cwd },
      };
      assert.equal(acpPermissionDisposition(autoAcceptEdits, commandSubjectRequest), "ask");
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "approval-required", cwd }, commandSubjectRequest),
        "ask",
      );
      assert.equal(
        acpPermissionDisposition(
          {
            runtimeMode: "full-access",
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          },
          commandSubjectRequest,
        ),
        "deny",
      );
      assert.equal(
        acpPermissionDisposition(
          {
            runtimeMode: "full-access",
            cwd,
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
          commandSubjectRequest,
        ),
        "deny",
      );
    }
    assert.equal(
      acpPermissionDisposition(
        { ...autoAcceptEdits, approvalPolicy: "on-request" },
        permissionRequest("edit", [{ path: "src/a.ts" }]),
      ),
      "ask",
    );
    // Full access and Auto are not narrowed.
    for (const runtimeMode of ["full-access", "auto"] as const) {
      assert.equal(
        acpPermissionDisposition(
          { runtimeMode, cwd },
          permissionRequest("edit", [{ path: outside }]),
        ),
        "allow",
      );
    }
  });

  it("asks about a file change whose path may mean another file to the agent", () => {
    const autoAcceptEdits: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd };
    const edit = (path: unknown) =>
      acpPermissionDisposition(
        autoAcceptEdits,
        permissionRequest("edit", [{ path }] as ReadonlyArray<EffectAcpSchema.ToolCallLocation>),
      );
    assert.equal(edit("src/a.ts"), "allow");
    assert.equal(edit("./src/../src/a.ts"), "allow");
    for (const path of [
      "",
      " ",
      "\n",
      7,
      null,
      undefined,
      ["src/a.ts"],
      "~",
      "~/notes.txt",
      "~other/notes.txt",
      `file://${cwd}/src/a.ts`,
      "file:src/a.ts",
      "vscode-remote://host/src/a.ts",
      "src/a.ts\0",
      `${cwd}/src/a.ts\0.png`,
      "src/../../up.ts",
      `${cwd}/../up.ts`,
    ]) {
      assert.equal(edit(path), "ask", JSON.stringify(path));
    }
    if (NodePath.sep === "/") {
      for (const path of ["C:\\work\\a.ts", "C:a.ts", "\\\\host\\share\\a.ts", "src\\..\\a.ts"]) {
        assert.equal(edit(path), "ask", path);
      }
    }
  });

  it("reads a request's diffs and raw input as well as its locations", () => {
    const autoAcceptEdits: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd };
    const outside = NodePath.resolve(process.cwd(), "outside-acp-permission-workspace", "file.ts");
    const edit = (toolCall: Record<string, unknown>) =>
      acpPermissionDisposition(autoAcceptEdits, {
        options: [],
        sessionId: "permission-session",
        toolCall: { kind: "edit", toolCallId: "permission-tool-call", ...toolCall },
      } as EffectAcpSchema.RequestPermissionRequest);
    const inside = [{ path: "src/a.ts" }];
    assert.equal(edit({ locations: inside, rawInput: { path: "src/a.ts" } }), "allow");
    assert.equal(edit({ content: [{ type: "diff", path: "src/a.ts", newText: "" }] }), "allow");
    assert.equal(edit({ rawInput: { file_path: "src/a.ts", command: "write" } }), "allow");
    for (const toolCall of [
      { locations: inside, content: [{ type: "diff", path: outside, newText: "" }] },
      { locations: inside, rawInput: { path: outside } },
      // The same key under another spelling still counts.
      { locations: inside, rawInput: { path: "src/a.ts", filePath: outside } },
      { locations: inside, rawInput: { path: "src/a.ts", file_path: outside } },
      { locations: inside, rawInput: { path: 7 } },
      { locations: inside, rawInput: { path: " " } },
      { locations: inside, content: [{ type: "diff", newText: "" }] },
      { locations: inside, content: [{ type: "diff", changes: {} }] },
      { locations: inside, content: [{ type: "_t3_unknown", originalType: "_patch", raw: {} }] },
      { locations: inside, content: "diff" },
      { locations: { path: "src/a.ts" } },
      // A diff that carries a path beside its changes changes both.
      {
        content: [
          { type: "diff", path: outside, changes: [{ operation: "modify", path: "src/a.ts" }] },
        ],
      },
      { content: [{ type: "diff", changes: [{ operation: "_swap", path: "src/a.ts" }] }] },
      {
        content: [
          { type: "diff", changes: [{ operation: "move", oldPath: outside, path: "src/a.ts" }] },
        ],
      },
      { content: [{ type: "diff", changes: [{ operation: "move", path: "src/a.ts" }] }] },
      // No path at all.
      {},
      { locations: [] },
      { rawInput: "src/a.ts" },
    ]) {
      assert.equal(edit(toolCall), "ask", JSON.stringify(toolCall));
    }
  });

  it("auto-allows read-kind permission requests under on-request approval", () => {
    for (const runtimePolicy of [
      { ...policy, approvalPolicy: "on-request" },
      { ...policy, approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } },
      { runtimeMode: "approval-required", cwd },
    ] satisfies ReadonlyArray<AcpRuntimePolicy>) {
      for (const kind of ["read", "search", "think"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), "allow");
      }
      for (const kind of ["edit", "delete", "move", "execute", "fetch", "other"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), "ask");
      }
    }
  });

  it.effect("denies mutations through workspace symlinks that escape the writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-permission-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-permission-outside-",
      });
      const outsideFile = path.join(outside, "existing.ts");
      yield* fileSystem.writeFileString(outsideFile, "outside");
      yield* fileSystem.symlink(outsideFile, path.join(workspace, "linked-file.ts"));
      yield* fileSystem.symlink(outside, path.join(workspace, "linked-directory"));

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-file.ts" }]),
        ),
        "deny",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/new-file.ts" }]),
        ),
        "deny",
        "a missing leaf below an escaping directory symlink must not be auto-approved",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/../escaped-file.ts" }]),
        ),
        "deny",
        "physical symlink traversal must be resolved before parent segments",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows existing and new files beneath canonical writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-permission-workspace-",
      });
      const workspaceLinkParent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-permission-link-parent-",
      });
      const workspaceLink = path.join(workspaceLinkParent, "workspace-link");
      yield* fileSystem.makeDirectory(path.join(workspace, "src"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(workspace, "src", "existing.ts"), "existing");
      yield* fileSystem.symlink(workspace, workspaceLink);

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspaceLink,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/existing.ts" }]),
        ),
        "allow",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/generated/new-file.ts" }]),
        ),
        "allow",
        "non-existent descendants of a real in-root ancestor remain writable",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("treats the thread's write-bound repositories as writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceCwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-policy-cwd-",
      });
      const boundRepo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-policy-bound-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-policy-outside-",
      });
      const workspace = workspaceRevision({ primary: workspaceCwd, bound: boundRepo });
      const policy: AcpRuntimePolicy = {
        runtimeMode: "auto-accept-edits",
        cwd: workspaceCwd,
        workspace,
      };
      const edit = (target: string) =>
        acpPermissionDisposition(policy, permissionRequest("edit", [{ path: target }]));

      assert.equal(edit(path.join(workspaceCwd, "src", "a.ts")), "allow");
      assert.equal(edit(path.join(boundRepo, "generated.ts")), "allow");
      assert.equal(edit(path.join(outside, "file.ts")), "ask");

      // A read-only binding stays outside the writable roots.
      const readOnlyBound: AcpRuntimePolicy = {
        ...policy,
        workspace: workspaceRevision({
          primary: workspaceCwd,
          bound: outside,
          boundAccessIntent: "read_only",
        }),
      };
      assert.equal(
        acpPermissionDisposition(
          readOnlyBound,
          permissionRequest("edit", [{ path: path.join(outside, "file.ts") }]),
        ),
        "ask",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("acpMcpToolApprovalElicitationDisposition", () => {
  it("applies runtime policy only to explicitly tagged MCP approval elicitations", () => {
    const fullAccess: AcpRuntimePolicy = {
      runtimeMode: "full-access",
      cwd: process.cwd(),
    };
    const approvalRequired: AcpRuntimePolicy = {
      runtimeMode: "approval-required",
      cwd: process.cwd(),
    };
    const tagged = {
      sessionId: "session-1",
      message: "Approve this request?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call" },
    } satisfies EffectAcpSchema.CreateElicitationRequest;

    assert.equal(acpMcpToolApprovalElicitationDisposition(fullAccess, tagged), "allow");
    assert.equal(acpMcpToolApprovalElicitationDisposition(approvalRequired, tagged), "ask");
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        { ...fullAccess, approvalPolicy: "on-request" },
        tagged,
      ),
      "ask",
    );
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        {
          runtimeMode: "auto-accept-edits",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
          },
        },
        tagged,
      ),
      "allow",
    );
    const { _meta: _tag, ...untagged } = tagged;
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        fullAccess,
        untagged,
        "mcp_tool_call_approval_exec-123",
      ),
      "allow",
    );
    assert.isUndefined(
      acpMcpToolApprovalElicitationDisposition(fullAccess, {
        ...tagged,
        _meta: { codex_approval_kind: "ordinary_form" },
      }),
    );
    assert.isUndefined(
      acpMcpToolApprovalElicitationDisposition(fullAccess, {
        sessionId: "session-1",
        message: "Authenticate",
        mode: "url",
        elicitationId: "elicitation-1",
        url: "https://example.com/login",
        _meta: { codex_approval_kind: "mcp_tool_call" },
      }),
    );
  });
});

describe("client terminal disposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-client-policy-workspace");

  it("asks in approval-required and auto-accept-edits, allows in auto and full access", () => {
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "approval-required", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto-accept-edits", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto", cwd }), "allow");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "full-access", cwd }), "allow");
  });

  it("denies terminals under explicit read-only and workspace-write sandboxes", () => {
    for (const sandboxPolicy of [
      { type: "readOnly" },
      { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    ]) {
      assert.equal(
        acpClientExecuteDisposition({
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy,
        }),
        "deny",
      );
    }
  });
});

describe("makeAcpClientPolicyGrants", () => {
  it("grants terminals only from execute approvals, never from any other approved kind", () => {
    const grants = makeAcpClientPolicyGrants();
    for (const toolKind of ["read", "edit", "switch_mode", "other", "unknown", "browse"]) {
      grants.recordApproval({ toolKind, scope: "session", turnKey: "turn-1" });
    }
    assert.isFalse(grants.allowsExecute("turn-1"));
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    assert.isTrue(grants.allowsExecute("turn-1"));
    assert.isFalse(grants.allowsExecute("turn-2"));
    assert.isFalse(grants.allowsExecute(null));
  });

  it("keeps accept-for-session command grants across turns", () => {
    const grants = makeAcpClientPolicyGrants();
    grants.recordApproval({ toolKind: "execute", scope: "session", turnKey: "turn-1" });
    assert.isTrue(grants.allowsExecute("turn-9"));
    assert.isTrue(grants.allowsExecute(null));
  });
});
