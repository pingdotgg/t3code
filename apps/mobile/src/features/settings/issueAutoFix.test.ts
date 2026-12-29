import { emptyIssueSelection, issueFixSelection } from "@t3tools/client-runtime/issue-fix";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueAutoFixError,
  type IssueAutoFixEnqueueIssuesInput,
} from "@t3tools/contracts/issueAutoFix";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-react-native";
import { expect, it, vi } from "vite-plus/test";
import { watchAutomation } from "../../../../mobile-nitro/src/features/issueAutoFix/Management";
import { ruleDraft, ruleForm } from "../../../../mobile-nitro/src/features/issueAutoFix/form";
import {
  autoFixSelection,
  selectionOptions,
} from "../../../../mobile-nitro/src/features/issueAutoFix/selection";

const projectId = ProjectId.make("app");
it("creates a new rule with safe workflow defaults, trimmed filters and localized numeric input", () => {
  const draft = ruleDraft(null, projectId, "phone");
  expect(ruleForm(draft).input).toBeNull();
  const { input } = ruleForm({
    ...draft,
    name: "  Bugs  ",
    matcher: {
      ...draft.matcher,
      titlePrefixes: " Bug, Crash, ",
      excludedLabels: "manual, later",
      authors: "alex, jamie",
    },
    dedupe: { ...draft.dedupe, similarityThreshold: "0,85" },
  });
  expect(input).not.toHaveProperty("id");
  expect(input).toMatchObject({
    name: "Bugs",
    projectId,
    matcher: {
      titlePrefixes: ["Bug", "Crash"],
      excludedLabels: ["manual", "later"],
      authors: ["alex", "jamie"],
      excludePullRequests: true,
    },
    dedupe: { similarityThreshold: 0.85, commentOnDuplicate: false },
    modelPolicy: { useProviderFallbackTiers: true, deviceId: "phone" },
    workflow: {
      baseBranch: "main",
      branchPrefix: "autofix/issue-",
      autoMergeOnCiPass: false,
      deleteWorktreeOnMerge: true,
    },
  });
});

it("queues only permitted open selections and leaves just the rejected batch selected", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("local");
  const first: EnvironmentIssueEntry = {
    environmentId,
    projectId,
    projectTitle: "App",
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/app",
    key: "42",
    displayKey: "#42",
    title: "Login",
    author: null,
    state: { category: "open", name: "Open" },
    url: "https://github.com/acme/app/issues/42",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  };
  const second = { ...first, scope: "acme/api" };
  const entries = [first, second];
  const writable = new Set([environmentId]);
  let selection = emptyIssueSelection();
  const set = (next: typeof selection) => {
    selection = next;
  };
  const fixes = () => issueFixSelection(entries, writable, selection, set);
  fixes().selectAll();
  const sent: (typeof IssueAutoFixEnqueueIssuesInput.Type)[] = [];
  const enqueue = (issues: readonly EnvironmentIssueEntry[], permitted = true) =>
    autoFixSelection({
      entries: issues,
      writable,
      selection,
      setSelection: set,
      registry,
      enqueue: {
        label: "enqueue",
        permissionAtom: () => Atom.make(permitted),
        run: (_, target) => {
          sent.push(target.input);
          return target.input.options?.scope === first.scope
            ? Effect.succeed({ runs: [] })
            : Effect.fail(new IssueAutoFixError({ message: "Unavailable" }));
        },
      },
      m: mSource,
      checked: fixes().checked,
      supported: () => true,
    });
  expect(enqueue(entries, false)).toBeNull();
  expect(enqueue([{ ...first, state: { category: "closed", name: "Closed" } }])).toBeNull();
  const { rule, ...options } = selectionOptions(null);
  const workflow = {
    ...options.workflow,
    goalMode: false,
    yoloMode: true,
    autoMergeOnCiPass: true,
    deleteWorktreeOnMerge: false,
  };
  const result = await enqueue(entries)?.start({ rule, ...options, workflow });
  expect(sent.map((input) => input.options)).toEqual([
    { ...options, scope: "acme/app", debounceSeconds: 5, workflow },
    { ...options, scope: "acme/api", debounceSeconds: 5, workflow },
  ]);
  expect(result).toContain("Unavailable");
  expect(selection.pending).toBe(false);
  expect(fixes().checked(first)).toBe(false);
  expect(fixes().checked(second)).toBe(true);
  registry.dispose();
});

it("discards interrupted reads and reloads both lists immediately on refresh or refocus", async () => {
  const registry = AtomRegistry.make();
  const listRules = vi.fn(() => Effect.succeed({ rules: [] }));
  const listRuns = vi.fn(() => Effect.succeed({ runs: [] }));
  const data = vi.fn();
  const watch = () =>
    watchAutomation(
      registry,
      { listRules: { label: "rules", run: listRules }, listRuns: { label: "runs", run: listRuns } },
      { environmentId: EnvironmentId.make("local"), input: {} },
      mSource,
      data,
      vi.fn(),
    );
  vi.useFakeTimers();
  try {
    const stop = watch();
    stop();
    const stopRefresh = watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(listRules).toHaveBeenCalledTimes(2);
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(data).toHaveBeenCalledTimes(1);
    stopRefresh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(data).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    registry.dispose();
  }
});
