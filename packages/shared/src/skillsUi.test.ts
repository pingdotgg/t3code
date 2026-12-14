import { describe, expect, it } from "vite-plus/test";
import type { ManagedSkill, SkillSnapshot, SkillJob, SkillSource } from "@t3tools/contracts";
import {
  skillGroups,
  skillRows,
  skillSelection,
  skillTargetGroups,
  skillDefaultTargetIds,
  skillBindingTargetIds,
  skillBatchBindingOperations,
  skillFailure,
  skillConfigurationJob,
  skillConfigurationFeedback,
  skillStatus,
  skillSourceFailure,
  skillUnlinkedManagedSkills,
  skillFollowsAllLocations,
  skillCanCheckUpdates,
  skillNextCheck,
  parseSkillInstallInput,
} from "./skillsUi.ts";

const skill: ManagedSkill = {
  id: "review",
  name: "review",
  description: "Review changes",
  sourceId: "local",
  sourceLabel: "Local import",
  locator: "/team",
  requestedSkill: "review",
  versions: [],
  activeDigest: null,
  availableDigest: null,
  bindings: [],
  policy: "automatic",
  status: "ready",
  failure: null,
  checkedAt: null,
};
const snapshot: SkillSnapshot = {
  sources: [],
  skills: [skill],
  customTargets: [],
  targets: [],
  operation: null,
  lastFailure: null,
  discovered: [
    {
      name: "external",
      path: "/plugins/skills/external/SKILL.md",
      provider: "Codex",
      external: true,
    },
    { name: "local", path: "/skills/local/SKILL.md", provider: "Codex" },
  ],
};

describe("skill management views", () => {
  it("exposes environment-level location feedback without hiding pending or failed work", () => {
    const first = { ...skill, activeDigest: "current", status: "pending" as const };
    const second = { ...first, id: "second", name: "second" };
    const completed = {
      id: "configure-review",
      input: { type: "configure", id: first.id, policy: "automatic", targetIds: [] },
      skillId: first.id,
      origin: "user",
      status: "completed",
      reason: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:00.000Z",
    } satisfies SkillJob;
    const data = { skills: [first, second], jobs: [completed] };
    expect(skillConfigurationFeedback({ ...data, jobs: [] })).toBeNull();
    expect(skillConfigurationFeedback(data)?.status).toBe("completed");
    for (const status of ["queued", "running", "waiting"] as const) {
      expect(
        skillConfigurationFeedback({
          ...data,
          jobs: [
            completed,
            {
              ...completed,
              id: "configure-second",
              input: { ...completed.input, id: second.id },
              skillId: second.id,
              status,
            },
          ],
        })?.status,
      ).toBe("pending");
    }
    const failed = {
      ...completed,
      id: "retry",
      status: "failed" as const,
      reason: "conflict" as const,
    };
    expect(
      skillConfigurationFeedback({
        ...data,
        skills: [{ ...first, failureReason: "conflict" }],
        jobs: [completed, failed],
      })?.status,
    ).toBe("failed");
    expect(
      skillConfigurationFeedback({
        skills: [{ ...first, failureReason: "conflict" }, second],
        jobs: [
          failed,
          { ...completed, input: { ...completed.input, id: second.id }, status: "running" },
        ],
      })?.status,
    ).toBe("failed");
    expect(skillConfigurationFeedback({ ...data, jobs: [completed, failed] })).toBeNull();
    expect(
      skillConfigurationFeedback({ ...data, jobs: [{ ...completed, status: "cancelled" }] }),
    ).toBeNull();
    const withMissingBinding = {
      ...first,
      bindings: [
        { id: "fixture", label: "Fixture", directory: "/fixture", status: "missing" as const },
      ],
    };
    expect(
      skillConfigurationFeedback({ skills: [withMissingBinding], jobs: [completed] }),
    ).toBeNull();
    const addition = {
      ...completed,
      input: { ...completed.input, locationChange: { mode: "add", directories: ["/new"] } },
    } satisfies SkillJob;
    const removal = {
      ...completed,
      input: { ...completed.input, locationChange: { mode: "remove", directories: ["/new"] } },
    } satisfies SkillJob;
    const newBinding = { id: "new", label: "New", directory: "/new", status: "linked" as const };
    const linked = {
      ...withMissingBinding,
      bindings: [...withMissingBinding.bindings, newBinding],
    };
    expect(skillConfigurationFeedback({ skills: [linked], jobs: [addition] })?.status).toBe(
      "completed",
    );
    expect(
      skillConfigurationFeedback({ skills: [withMissingBinding], jobs: [addition] }),
    ).toBeNull();
    const missing = { ...first, bindings: [{ ...newBinding, status: "missing" as const }] };
    expect(skillConfigurationFeedback({ skills: [missing], jobs: [addition] })).toBeNull();
    expect(
      skillConfigurationFeedback({ skills: [{ ...missing, activeDigest: null }], jobs: [addition] })
        ?.status,
    ).toBe("completed");
    expect(
      skillConfigurationFeedback({ skills: [withMissingBinding], jobs: [removal] })?.status,
    ).toBe("completed");
    expect(skillConfigurationFeedback({ skills: [linked], jobs: [removal] })).toBeNull();
  });

  it("keeps configuration failures only while they match the current skill error", () => {
    const job: SkillJob = {
      id: "configure-review",
      input: { type: "configure", id: skill.id, policy: "automatic", targetIds: [] },
      origin: "user",
      status: "failed",
      reason: "conflict",
      createdAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(skillConfigurationJob({ ...skill, failureReason: "conflict" }, [job])).toBe(job);
    expect(skillConfigurationJob({ ...skill, failureReason: null }, [job])).toBeUndefined();
    expect(skillConfigurationJob(skill, [{ ...job, reason: null }])).toBeUndefined();
    expect(
      skillConfigurationJob({ ...skill, failureReason: "local-changes" }, [job]),
    ).toBeUndefined();
    const queued = { ...job, id: "retry", status: "queued" as const, reason: null };
    expect(skillConfigurationJob(skill, [job, queued])).toBe(queued);
    expect(skillConfigurationJob({ ...skill, id: "other" }, [job])).toBeUndefined();
    expect(skillConfigurationJob(skill)).toBeUndefined();
  });

  it("does not flag snapshots without update requirements as needing attention", () => {
    for (const policy of ["manual", "pinned"] as const) {
      const current = { ...skill, snapshotOnly: true, policy };
      expect(skillStatus(current)).toBe("Saved to library");
      expect(skillRows({ ...snapshot, skills: [current] }).counts.attention).toBe(0);
    }
  });

  it("filters by physical usage location across target aliases and saved bindings", () => {
    const current = { id: "codex", label: "Codex", directory: "/current" };
    const alias = { ...current, id: "alias" };
    const legacy = { ...current, directory: "/legacy", status: "missing" as const };
    const data: SkillSnapshot = {
      ...snapshot,
      targets: [current, alias, { ...current, id: "different", directory: "/empty" }],
      skills: [
        { ...skill, bindings: [legacy, { ...alias, status: "linked" }] },
        { ...skill, id: "unbound", name: "unbound" },
      ],
      discovered: [
        { ...snapshot.discovered[0]!, targetIds: [current.id] },
        { ...snapshot.discovered[1]!, targetIds: [current.id, alias.id, "removed"] },
      ],
    };
    const atCurrent = skillRows(data, "", "all", false, null, current.directory);
    expect(atCurrent.rows.map((row) => row.name)).toEqual(["local", "review"]);
    expect(
      atCurrent.locations.map(({ directory, count, available }) => [directory, count, available]),
    ).toEqual([
      [current.directory, 2, true],
      ["/empty", 0, true],
      [legacy.directory, 1, false],
    ]);
    expect(
      skillRows(data, "", "all", false, null, legacy.directory).rows.map((row) => row.key),
    ).toEqual([skill.id]);
    expect(
      skillRows(data, "review", "managed", true, "local", current.directory).rows.map(
        (row) => row.key,
      ),
    ).toEqual([skill.id]);
    expect(skillRows(data, "review", "unmanaged", true, "local", current.directory).rows).toEqual(
      [],
    );
    expect(
      skillRows(data, "", "all", true, null, current.directory).rows.map((row) => row.name),
    ).toEqual(["external", "local", "review"]);
    expect(skillRows(data, "", "all", false, null, "/empty").rows).toEqual([]);
    const missingLocation = skillRows(data, "", "all", false, null, "/removed");
    expect(missingLocation.locationFilter).toBeNull();
    expect(missingLocation.rows.map((row) => row.name)).toEqual(["local", "review", "unbound"]);
  });

  it("keeps matching source failures local without hiding unrelated errors", () => {
    const failed: SkillSnapshot = {
      ...snapshot,
      lastFailure: "The installer failed",
      lastFailureReason: "installer-failed",
      lastFailureDiagnostics: "Installer exited with code 1",
      sources: [
        {
          id: "community",
          label: "Git / HTTP",
          kind: "skills",
          enabled: true,
          executable: "",
          registry: "",
          health: {
            checkedAt: "2026-01-01T00:00:00.000Z",
            reason: "installer-failed",
            detail: "Installer exited with code 1",
          },
        },
      ],
    };
    expect(skillSourceFailure(failed)?.id).toBe("community");
    expect(skillSourceFailure({ ...failed, lastFailureReason: "io" })).toBeUndefined();
    expect(
      skillSourceFailure({ ...failed, lastFailureDiagnostics: "A different failure" }),
    ).toBeUndefined();
    expect(skillSourceFailure({ ...failed, lastFailure: null })).toBeUndefined();
    expect(
      skillSourceFailure({
        ...failed,
        lastFailure: "Installer exited with code 1",
        lastFailureDiagnostics: null,
      })?.id,
    ).toBe("community");
  });

  it("hides external skills by default and keeps counts consistent with visible ownership", () => {
    expect(skillRows(snapshot).rows.map((row) => row.name)).toEqual(["local", "review"]);
    expect(skillRows(snapshot).counts).toEqual({
      all: 2,
      managed: 1,
      unmanaged: 1,
      updates: 0,
      attention: 0,
    });
    expect(skillRows(snapshot, "", "managed", true).rows.map((row) => row.key)).toEqual([skill.id]);
    expect(skillRows(snapshot, "external", "managed", true).rows).toHaveLength(0);
    expect(skillRows(snapshot, "review", "managed").rows.map((row) => row.key)).toEqual([skill.id]);
    const failed = {
      ...skill,
      id: "failed",
      status: "failed" as const,
      failureReason: "conflict" as const,
    };
    const managed = skillRows({ ...snapshot, skills: [skill, failed] }, "", "managed");
    expect(managed.counts.managed).toBe(2);
    expect(managed.rows.map((row) => row.key)).toEqual([failed.id, skill.id]);
    expect(skillRows(snapshot, "", "all", true).rows).toHaveLength(3);
    expect(skillRows(snapshot, "external").rows).toHaveLength(0);
    expect(skillRows(snapshot, "external", "all", true).rows).toHaveLength(1);
    const sourced = {
      ...snapshot,
      discovered: snapshot.discovered.map((entry) =>
        entry.name === "local"
          ? {
              ...entry,
              origin: {
                sourceId: "community",
                locator: "owner/repo",
                skill: "local",
                evidence: "git",
              },
            }
          : entry,
      ),
    };
    expect(skillRows(sourced, "", "all", false, "local").rows.map((row) => row.name)).toEqual([
      "review",
    ]);
    expect(skillRows(sourced, "", "all", false, "community").rows.map((row) => row.name)).toEqual([
      "local",
    ]);
    expect(skillRows(sourced, "", "managed", false, "community").rows).toHaveLength(0);
    expect(skillRows(sourced, "missing", "all", false, "community").rows).toHaveLength(0);
    expect(skillRows(sourced, "", "all", false, "").rows).toHaveLength(0);
    expect(skillRows(sourced, "", "all", true, "").rows.map((row) => row.name)).toEqual([
      "external",
    ]);
    const inheritedId = {
      ...snapshot,
      skills: [{ ...skill, sourceId: "constructor" }],
      discovered: [],
    };
    expect(skillRows(inheritedId).sourceCounts["constructor"]).toBe(1);
    expect(skillRows(inheritedId, "", "all", false, "constructor").rows).toHaveLength(1);
  });

  it("groups a package by its source while retaining independent children", () => {
    const second = { ...skill, id: "debugging", name: "debugging", requestedSkill: "debugging" };
    const groups = skillGroups(
      skillRows({ ...snapshot, discovered: [], skills: [skill, second] }).rows,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows.map((row) => row.name)).toEqual(["debugging", "review"]);
    expect(
      skillGroups(
        skillRows({
          ...snapshot,
          discovered: [],
          skills: [skill, { ...second, locator: "/other" }],
        }).rows,
      ),
    ).toHaveLength(2);
  });

  it("merges directory instances and preserves all target ids", () => {
    const targets = [
      { id: "codex", label: "Codex", directory: "/skills" },
      { id: "chatgpt", label: "ChatGPT", directory: "/skills" },
      { id: "claude", label: "Claude", directory: "/claude" },
    ];
    expect(
      skillTargetGroups(targets).map((group) => [group.directory, group.targets.map((t) => t.id)]),
    ).toEqual([
      ["/skills", ["codex", "chatgpt"]],
      ["/claude", ["claude"]],
    ]);
    const available = [
      ...targets,
      { id: "directory:shared", label: "Shared", directory: "/shared" },
      { id: "disabled", label: "Disabled", directory: "/disabled", enabled: false },
    ];
    expect(skillDefaultTargetIds(available)).toEqual([
      "codex",
      "chatgpt",
      "claude",
      "directory:shared",
    ]);
    expect(skillDefaultTargetIds(available, ["claude", "disabled", "missing"])).toEqual([
      "codex",
      "chatgpt",
      "claude",
      "directory:shared",
    ]);
    expect(skillDefaultTargetIds(targets)).toEqual(["codex", "chatgpt", "claude"]);
    expect(skillDefaultTargetIds([{ ...available[3]!, enabled: false }])).toEqual([]);
    expect(
      skillBindingTargetIds(available, [
        { directory: "/skills" },
        { directory: "/skills" },
        { directory: "/removed-account" },
        { directory: "/disabled" },
      ]),
    ).toEqual(["codex", "chatgpt"]);
    expect(skillBindingTargetIds(available, [])).toEqual([]);
    expect(skillBindingTargetIds(available, [{ directory: "/claude" }])).toEqual(["claude"]);
  });

  it("adds and removes batch locations without replacing each skill's other bindings", () => {
    const targets = [
      { id: "codex", label: "Codex", directory: "/codex" },
      { id: "alias", label: "Codex account", directory: "/codex" },
      { id: "claude", label: "Claude", directory: "/claude" },
      { id: "shared", label: "Shared", directory: "/shared" },
    ];
    const skills: ManagedSkill[] = [
      { ...skill, bindings: [{ ...targets[0]!, status: "linked" }] },
      { ...skill, id: "debug", policy: "pinned", bindings: [{ ...targets[2]!, status: "linked" }] },
    ];
    expect(skillBatchBindingOperations(skills, targets, ["shared", "shared"], "add")).toEqual([
      {
        type: "configure",
        id: "review",
        policy: "automatic",
        targetIds: ["codex", "alias", "shared"],
      },
      { type: "configure", id: "debug", policy: "pinned", targetIds: ["claude", "shared"] },
    ]);
    expect(skillBatchBindingOperations(skills, targets, ["alias"], "remove")).toEqual([
      { type: "configure", id: "review", policy: "automatic", targetIds: [] },
    ]);
    expect(skillBatchBindingOperations(skills, targets, ["codex"], "add")).toEqual([
      { type: "configure", id: "debug", policy: "pinned", targetIds: ["claude", "codex", "alias"] },
    ]);
    const movedTargets = targets.map((target) =>
      target.id === "codex" ? { ...target, directory: "/new-codex" } : target,
    );
    expect(skillBatchBindingOperations(skills, movedTargets, ["shared"], "add")).toEqual([
      { type: "configure", id: "review", policy: "automatic", targetIds: ["alias", "shared"] },
      { type: "configure", id: "debug", policy: "pinned", targetIds: ["claude", "shared"] },
    ]);
    expect(skillBatchBindingOperations(skills, movedTargets, ["codex"], "remove")).toEqual([]);
    expect(skillBatchBindingOperations(skills, movedTargets, ["alias"], "remove")).toEqual([
      { type: "configure", id: "review", policy: "automatic", targetIds: [] },
    ]);
    expect(
      skillBatchBindingOperations(
        skills,
        movedTargets.filter((target) => target.id !== "alias"),
        ["shared"],
        "add",
      ),
    ).toBeNull();
    expect(skillBatchBindingOperations(skills, targets, [], "remove")).toEqual([]);
    expect(skillBatchBindingOperations(skills, targets, ["missing"], "add")).toEqual([]);
    expect(
      skillBatchBindingOperations(
        skills,
        targets.map((target) => ({ ...target, enabled: false })),
        ["shared"],
        "add",
      ),
    ).toEqual([]);
    const orphan = {
      ...skill,
      id: "retired-review",
      bindings: [
        { id: "removed", label: "Removed", directory: "/removed", status: "missing" as const },
      ],
    };
    expect(skillBatchBindingOperations([orphan], targets, ["shared"], "add")).toBeNull();
    expect(
      skillBatchBindingOperations([orphan, ...skills], targets, ["shared"], "add", true),
    ).toEqual([
      {
        type: "configure",
        id: "retired-review",
        locationChange: { mode: "add", directories: ["/shared"] },
      },
      {
        type: "configure",
        id: "review",
        locationChange: { mode: "add", directories: ["/shared"] },
      },
      { type: "configure", id: "debug", locationChange: { mode: "add", directories: ["/shared"] } },
    ]);
    expect(
      skillBatchBindingOperations([orphan, ...skills], targets, ["alias"], "remove", true),
    ).toEqual([
      {
        type: "configure",
        id: "review",
        locationChange: { mode: "remove", directories: ["/codex"] },
      },
    ]);
  });

  it("selects multiple skills without discarding policy or usage locations", () => {
    const selection = {
      ...skill,
      failureReason: "select-skill" as const,
      choices: ["review", "debugging"],
    };
    expect(skillStatus(selection)).toBe("Choose skills to install");
    expect(skillStatus({ ...selection, status: "fetching", failureReason: null })).toBe(
      "Downloading package",
    );
    expect(skillFailure(selection)).toBeNull();
    const input = {
      ...skill,
      bindings: [{ id: "codex", label: "Codex", directory: "/skills", status: "missing" as const }],
    };
    expect(skillSelection(input, ["review", "debugging", "debugging"])).toEqual({
      type: "batch",
      operations: [
        { type: "select", id: "review", skill: "review" },
        {
          type: "install",
          sourceId: "local",
          locator: "/team",
          skill: "debugging",
          targetIds: ["codex"],
          policy: "automatic",
        },
      ],
    });
    expect(skillSelection(input, [])).toEqual({ type: "batch", operations: [] });
  });
});

const installSources: SkillSource[] = [
  {
    id: "community",
    label: "GitHub",
    kind: "skills",
    enabled: true,
    executable: "",
    registry: "",
  },
  {
    id: "meituan",
    label: "Meituan Skills",
    kind: "mtskills",
    enabled: true,
    executable: "",
    registry: "",
  },
  {
    id: "local",
    label: "Local import",
    kind: "local",
    enabled: true,
    executable: "",
    registry: "",
  },
];

describe("smart install helpers", () => {
  it("lists skills that are not linked to a location yet", () => {
    const ready = { ...skill, activeDigest: "current" };
    const linked = {
      ...ready,
      bindings: [{ id: "codex", label: "Codex", directory: "/skills", status: "linked" as const }],
    };
    expect(skillUnlinkedManagedSkills([ready], "/skills")).toEqual([ready]);
    expect(skillUnlinkedManagedSkills([linked], "/skills")).toEqual([]);
    expect(skillUnlinkedManagedSkills([linked], "/other")).toEqual([linked]);
    expect(skillUnlinkedManagedSkills([{ ...ready, activeDigest: null }], "/skills")).toEqual([]);
    for (const status of ["fetching", "removing", "pending", "failed"] as const) {
      expect(skillUnlinkedManagedSkills([{ ...ready, status }], "/skills")).toEqual(
        status === "fetching" || status === "removing" ? [] : [{ ...ready, status }],
      );
    }
  });

  it("recognizes skills that follow every location", () => {
    expect(skillFollowsAllLocations({ bindingScope: "all" })).toBe(true);
    expect(skillFollowsAllLocations({ bindingScope: "selected" })).toBe(false);
    expect(skillFollowsAllLocations({})).toBe(false);
  });
});

describe("parseSkillInstallInput", () => {
  it("parses Vercel skills CLI commands", () => {
    const expected = {
      sourceId: "community",
      locator: "vercel-labs/agent-skills",
      skill: "",
      matchedCommand: true,
    };
    expect(
      parseSkillInstallInput("npx skills add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(
      parseSkillInstallInput("npx skills@1.7.4 add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(
      parseSkillInstallInput("npx -y skills add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(
      parseSkillInstallInput("npx --yes skills add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(
      parseSkillInstallInput("pnpx skills add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(
      parseSkillInstallInput("bunx skills add vercel-labs/agent-skills", installSources),
    ).toEqual(expected);
    expect(parseSkillInstallInput("skills add vercel-labs/agent-skills", installSources)).toEqual(
      expected,
    );
    expect(
      parseSkillInstallInput("  $ npx skills add vercel-labs/agent-skills  ", installSources),
    ).toEqual(expected);
  });

  it("extracts the optional skill name from Vercel CLI flags", () => {
    const base = {
      sourceId: "community",
      locator: "vercel-labs/agent-skills",
      matchedCommand: true,
    };
    for (const command of [
      "npx skills add vercel-labs/agent-skills --skill frontend-design",
      "npx skills add vercel-labs/agent-skills --skill=frontend-design",
      "npx skills add vercel-labs/agent-skills -s frontend-design",
      "npx skills add vercel-labs/agent-skills -s=frontend-design",
      "npx skills add 'vercel-labs/agent-skills' --skill \"frontend-design\"",
    ]) {
      expect(parseSkillInstallInput(command, installSources)).toEqual({
        ...base,
        skill: "frontend-design",
      });
    }
    expect(
      parseSkillInstallInput("npx skills add vercel-labs/agent-skills --skill '*'", installSources),
    ).toEqual({ ...base, skill: "" });
    expect(
      parseSkillInstallInput("npx skills add vercel-labs/agent-skills --skill", installSources),
    ).toEqual({ ...base, skill: "" });
    expect(parseSkillInstallInput("npx skills add --skill foo", installSources)).toBeNull();
    expect(parseSkillInstallInput("npx something add owner/repo", installSources)).toBeNull();
  });

  it("parses Meituan mtskills CLI commands", () => {
    const named = {
      sourceId: "meituan",
      locator: "mtcurl",
      skill: "",
      matchedCommand: true,
    };
    for (const command of [
      "mtskills i mtcurl",
      "mtskills install mtcurl",
      "npx @mtfe/mtskills i mtcurl",
      "npx -y @mtfe/mtskills@9.6.0 i mtcurl",
      "npx --yes @mtfe/mtskills install mtcurl",
      "mtskills i --target-dir /tmp/skills --sync-agents -y mtcurl",
      "mtskills i --target-dir=/tmp/skills mtcurl",
    ]) {
      expect(parseSkillInstallInput(command, installSources)).toEqual(named);
    }
    const byId = { sourceId: "meituan", locator: "mt", skill: "12345", matchedCommand: true };
    for (const command of [
      "mtskills i mt --id 12345",
      "mtskills i --id 12345",
      "mtskills install mt --id=12345",
      "npx -y @mtfe/mtskills@9.6.0 install --id 12345",
    ]) {
      expect(parseSkillInstallInput(command, installSources)).toEqual(byId);
    }
    expect(parseSkillInstallInput("mtskills i", installSources)).toBeNull();
    expect(parseSkillInstallInput("mtskills remove mtcurl", installSources)).toBeNull();
  });

  it("parses direct Git, GitHub and owner/repo inputs", () => {
    const skills = {
      sourceId: "community",
      skill: "",
      matchedCommand: false,
    };
    for (const locator of [
      "https://github.com/owner/repo",
      "https://github.com/owner/repo.git",
      "https://example.com/path/skill.git",
      "git@github.com:owner/repo.git",
      "owner/repo",
      "owner/repo@v1.2.3",
      "my-org/my.repo_name",
    ]) {
      expect(parseSkillInstallInput(locator, installSources)).toEqual({ ...skills, locator });
    }
    expect(parseSkillInstallInput("'owner/repo'", installSources)).toEqual({
      ...skills,
      locator: "owner/repo",
    });
  });

  it("parses direct local absolute and home paths", () => {
    const local = { sourceId: "local", skill: "", matchedCommand: false };
    expect(parseSkillInstallInput("/Users/me/skills/review", installSources)).toEqual({
      ...local,
      locator: "/Users/me/skills/review",
    });
    expect(parseSkillInstallInput("~/skills/review", installSources)).toEqual({
      ...local,
      locator: "~/skills/review",
    });
    expect(parseSkillInstallInput('"/Users/me/my skills"', installSources)).toEqual({
      ...local,
      locator: "/Users/me/my skills",
    });
    for (const value of ["./review", "../review", "~review"]) {
      expect(parseSkillInstallInput(value, installSources)).toBeNull();
    }
    expect(parseSkillInstallInput("/", installSources)).toEqual({ ...local, locator: "/" });
    expect(parseSkillInstallInput("~/skills/review", [])).toEqual({
      locator: "~/skills/review",
      skill: "",
      matchedCommand: false,
    });
  });

  it("omits the source when no matching source is enabled", () => {
    const disabled: SkillSource[] = installSources.map((source) => ({ ...source, enabled: false }));
    expect(parseSkillInstallInput("npx skills add owner/repo", disabled)).toEqual({
      locator: "owner/repo",
      skill: "",
      matchedCommand: true,
    });
    expect(parseSkillInstallInput("mtskills i mtcurl", disabled)).toEqual({
      locator: "mtcurl",
      skill: "",
      matchedCommand: true,
    });
    expect(parseSkillInstallInput("owner/repo", disabled)).toEqual({
      locator: "owner/repo",
      skill: "",
      matchedCommand: false,
    });
    const skillsFirst: SkillSource[] = [
      { ...installSources[0]!, enabled: false },
      { ...installSources[0]!, id: "second" },
      installSources[1]!,
      installSources[2]!,
    ];
    expect(parseSkillInstallInput("owner/repo", skillsFirst)?.sourceId).toBe("second");
  });

  it("returns null for free-form text and empty input", () => {
    for (const value of ["", "   ", "$ ", "mtcurl", "install something", "foo bar"]) {
      expect(parseSkillInstallInput(value, installSources)).toBeNull();
    }
  });
});

describe("skillNextCheck", () => {
  it("returns the next scheduled check only for installed auto-checked skills", () => {
    const installed: ManagedSkill = {
      ...skill,
      activeDigest: "digest-1",
      checkedAt: "2026-12-07T02:24:08.000Z",
    };
    expect(skillNextCheck(installed)).toBe("2026-12-08T02:24:08.000Z");
    expect(skillNextCheck({ ...installed, lastAttemptAt: "2026-12-07T03:00:00.000Z" })).toBe(
      "2026-12-08T03:00:00.000Z",
    );
    expect(skillNextCheck({ ...installed, activeDigest: null })).toBeNull();
    expect(skillNextCheck({ ...installed, policy: "manual" })).toBeNull();
    expect(skillNextCheck({ ...installed, policy: "pinned" })).toBeNull();
    expect(skillNextCheck({ ...installed, snapshotOnly: true })).toBeNull();
    const sources: SkillSource[] = [
      {
        id: "local",
        label: "Local import",
        kind: "local",
        enabled: true,
        executable: "",
        registry: "",
      },
      {
        id: "off",
        label: "Disabled",
        kind: "skills",
        enabled: false,
        executable: "",
        registry: "",
      },
    ];
    expect(skillCanCheckUpdates(installed, sources)).toBe(true);
    expect(skillCanCheckUpdates({ ...installed, snapshotOnly: true }, sources)).toBe(false);
    expect(skillCanCheckUpdates({ ...installed, sourceId: "off" }, sources)).toBe(false);
  });
});
