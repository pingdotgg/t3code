import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveIssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import {
  ruleDraft,
  runStatusLabel,
  serializeRule,
  toggleDevice,
} from "./issueAutoFixSettings.logic";

const projectId = ProjectId.make("project");

describe("Issue Auto-Fix", () => {
  it("previews the same options it saves and keeps identity and device overrides when editing", () => {
    const rule = resolveIssueAutoFixRule(
      {
        projectId,
        name: "Bugs",
        scope: "studio/ui",
        defaultEnvironmentId: "laptop",
        fallbackEnvironmentIds: ["desktop", "studio"],
        modelPolicy: { deviceId: "laptop" },
        workflow: { deleteWorktreeOnMerge: false, autoMergeOnCiPass: true },
      },
      "bugs",
    );
    const draft = ruleDraft(projectId, rule);
    const form = serializeRule({
      ...draft,
      matcher: {
        ...draft.matcher,
        titlePrefixes: " [BUG], fix:\n[AUTO], [BUG] ",
        titleRegex: "^bug ",
        requiredLabels: "ready, triaged",
        authors: "sam, jo",
      },
    });
    expect(form.canSave).toBe(true);
    expect(form.input).toEqual({
      ...rule,
      matcher: {
        ...rule.matcher,
        titlePrefixes: ["[BUG]", "fix:", "[AUTO]"],
        titleRegex: "^bug ",
        requiredLabels: ["ready", "triaged"],
        authors: ["sam", "jo"],
      },
    });
    expect(form.input).toMatchObject(form.preview.options);
    expect(form.preview.options).not.toHaveProperty("id");
  });

  it("rejects unsafe or invalid patterns in the corresponding field before preview and save", () => {
    const draft = { ...ruleDraft(projectId), name: "Bugs" };
    const check = (titleRegex: string, bodyRegex: string) =>
      serializeRule({ ...draft, matcher: { ...draft.matcher, titleRegex, bodyRegex } });
    expect(check("(a+)+", "")).toMatchObject({
      invalidTitle: true,
      invalidBody: false,
      canSave: false,
      validOptions: false,
    });
    expect(check("^fix:", "[")).toMatchObject({
      invalidTitle: false,
      invalidBody: true,
      canSave: false,
      validOptions: false,
    });
    expect(check("^fix:", "")).toMatchObject({
      canSave: true,
      input: { matcher: { bodyRegex: null } },
    });
  });

  it("keeps offline devices until removed and restores local scope when the last device is cleared", () => {
    const ids = toggleDevice(["offline"], "laptop");
    expect(ids).toEqual(["offline", "laptop"]);
    const draft = ruleDraft(projectId);
    expect(
      serializeRule({ ...draft, allowedEnvironmentIds: ids }).preview.options.allowedEnvironmentIds,
    ).toEqual(ids);
    expect(toggleDevice(toggleDevice(ids, "offline"), "laptop")).toEqual([]);
  });

  it("does not silently coerce an empty cooldown to zero or accept out-of-bounds scheduling", () => {
    const draft = { ...ruleDraft(projectId), name: "Bugs" };
    expect(
      serializeRule({ ...draft, dedupe: { ...draft.dedupe, cooldownMinutes: "" } }).canSave,
    ).toBe(false);
    expect(serializeRule({ ...draft, debounceSeconds: "4" }).canSave).toBe(false);
    expect(serializeRule({ ...draft, pollIntervalSeconds: "3601" }).canSave).toBe(false);
  });

  it("distinguishes waiting from concurrency queues and preserves tracker keys for duplicates", () => {
    const dueAt = "2026-11-15T12:00:00.000Z";
    const now = Date.parse(dueAt);
    const run = { status: "queued", duplicateOfIssueKey: null, dueAt } as const;
    expect(mSource(runStatusLabel(run, now - 1))).toBe("Waiting for debounce");
    expect(mSource(runStatusLabel(run, now))).toBe("Queued");
    const duplicate = (key: string) =>
      mSource(runStatusLabel({ ...run, status: "duplicate", duplicateOfIssueKey: key }, now));
    expect(duplicate("138")).toBe("Duplicate of #138");
    expect(duplicate("UI-20")).toBe("Duplicate of UI-20");
  });
});
