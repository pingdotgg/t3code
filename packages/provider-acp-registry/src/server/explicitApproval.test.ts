import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import { AcpRegistrySettings } from "../settings.ts";
import {
  sandboxReviewEnvironment,
  explicitApprovalDisposition,
  explicitApprovalOptions,
  explicitAnswerableOptions,
} from "./explicitApproval.ts";

const request = {
  sessionId: "synthetic-session",
  toolCall: { toolCallId: "synthetic-call", kind: "execute" },
  options: [
    { optionId: "once", kind: "allow_once", name: "Override once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "no", kind: "reject_once", name: "Reject" },
  ],
} satisfies AcpSchema.RequestPermissionRequest;

describe("explicit tool approval", () => {
  it("requires a human response even when the runtime would auto-approve", () => {
    assert.equal(
      explicitApprovalDisposition(
        { cwd: "/workspace", runtimeMode: "full-access", approvalPolicy: "never" },
        request,
      ),
      "ask",
    );
    assert.equal(
      explicitApprovalDisposition(
        { cwd: "/workspace", runtimeMode: "auto-accept-edits", approvalPolicy: "never" },
        { ...request, toolCall: { ...request.toolCall, kind: "read" } },
      ),
      "ask",
    );
    assert.equal(
      explicitApprovalDisposition(
        {
          runtimeMode: "full-access",
          cwd: "/workspace",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        },
        request,
      ),
      "deny",
    );
  });

  it("offers only the native action's one-time approval and rejection", () => {
    assert.deepEqual(explicitApprovalOptions(request), [
      { decision: "accept", label: "Override once" },
      { decision: "decline", label: "Reject" },
    ]);
    assert.deepEqual(
      explicitAnswerableOptions(request).map((option) => option.optionId),
      ["once", "no"],
    );
    assert.deepEqual(
      explicitApprovalOptions({
        ...request,
        options: request.options.filter((option) => option.kind !== "allow_once"),
      }),
      [{ decision: "decline", label: "Reject" }],
    );
  });

  it("keeps existing providers unchanged unless an administrator enables the setting", () => {
    const decode = Schema.decodeUnknownSync(AcpRegistrySettings);
    assert.isFalse(decode({}).requireExplicitToolApproval);
    assert.isTrue(
      decode({ source: "local", requireExplicitToolApproval: true }).requireExplicitToolApproval,
    );
  });
});

it("passes review IDs only to a configured local broker", () => {
  const decode = Schema.decodeUnknownSync(AcpRegistrySettings);
  const config = {
    sandboxDecisionModel: "judge",
    sandboxReviewModel: "reader",
    sandboxReviewPolicy: "files-only",
  };
  assert.isUndefined(sandboxReviewEnvironment(decode({ source: "local" })));
  assert.isUndefined(sandboxReviewEnvironment(decode({ source: "registry", ...config })));
  assert.deepEqual(sandboxReviewEnvironment(decode({ source: "local", ...config })), {
    T3CODE_SANDBOX_REVIEW: JSON.stringify({
      decisionModel: "judge",
      reviewModel: "reader",
      policy: "files-only",
    }),
  });
});

it("rejects commands in policy IDs", () => {
  const decode = Schema.decodeUnknownSync(AcpRegistrySettings);
  assert.throws(() => decode({ source: "local", sandboxReviewPolicy: "sh -c run" }));
  assert.throws(() => decode({ source: "local", sandboxReviewPolicy: "/tmp/check.sh" }));
});
