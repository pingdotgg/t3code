import { expect, it } from "@effect/vitest";
import { approvalTextParts } from "@t3tools/client-runtime/state/thread-requests";
import { mSource } from "gt-i18n";
import { approvalActions, approvalHeader, approvalSectionText } from "./approvalCard.ts";

it("names the operation and gives a push hook question priority over the app name", () => {
  expect(approvalHeader({ requestKind: "command" }, mSource).title).toBe("Run command");
  expect(approvalHeader({ requestKind: "file-change" }, mSource).title).toBe("Edit files");
  expect(approvalHeader({ requestKind: "file-read" }, mSource).title).toBe("Read file");
  expect(approvalHeader({ requestKind: "permission" }, mSource).title).toBe("Permission request");
  expect(
    approvalHeader({ requestKind: "mcp-elicitation", appName: "Calendar" }, mSource).title,
  ).toBe("Calendar");
  expect(
    approvalHeader(
      {
        requestKind: "command",
        appName: "Git",
        pushHooks: { branch: "main", commands: [], files: ["pre-push"] },
      },
      mSource,
    ).title,
  ).toBe("Run this repository's push hooks?");
});

it("pairs the one-time decision with rejection and gates project scope without losing warnings", () => {
  const approval = {
    responseCapability: "live",
    options: [
      { decision: "acceptForSession", label: "Allow session" },
      { decision: "acceptAlways", label: "Remember", scope: "project", warning: "All future runs" },
      { decision: "cancel", label: "Cancel" },
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Deny" },
    ],
  } as const;
  const access = { canOperate: true, responding: false, canRememberApproval: false };
  const actions = approvalActions(approval, access, mSource);
  expect(actions.warning).toBe("All future runs");
  expect(actions.rows).toEqual([
    [
      { decision: "accept", label: "Allow once", tone: "primary" },
      { decision: "decline", label: "Deny", tone: "danger" },
    ],
    [
      { decision: "acceptForSession", label: "Allow session", tone: "secondary" },
      { decision: "cancel", label: "Cancel", tone: "secondary" },
    ],
  ]);
  const cancellable = approvalActions(
    { ...approval, options: approval.options.filter((option) => option.decision !== "decline") },
    access,
    mSource,
  );
  expect(cancellable.rows[0]?.map((action) => action.decision)).toEqual(["accept", "cancel"]);
  const writable = approvalActions(approval, { ...access, canRememberApproval: true }, mSource);
  expect(writable.rows.flat()).toContainEqual({
    decision: "acceptAlways",
    label: "Always allow in this project",
    tone: "secondary",
  });
});

it("copies the same visible characters as each preview without reintroducing a hidden middle", () => {
  const detail = approvalTextParts("echo\rhidden!end", {
    length: 8,
    tailLength: 3,
    namedRuns: 5,
    tailNamedRuns: 2,
  });
  expect(detail.hiddenLength).toBe(7);
  expect(approvalSectionText(detail.parts)).toBe("echo\\r");
  expect(approvalSectionText(detail.tail)).toBe("end");
});
