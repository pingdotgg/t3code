import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_RUNTIME_PRESETS,
  ProjectId,
  type ProjectRuntimeId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  expandProjectRuntimeArgs,
  isProjectRuntimeRetryableFailure,
  projectRuntimePathMapProblems,
  toHostPath,
  toRuntimePath,
} from "./projectRuntimes.ts";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import { parseT3ProjectFile } from "./t3ProjectFile.ts";

const cfg = PROJECT_RUNTIME_PRESETS[0]!.runtime;
const runtimeId = (id: string) => id as ProjectRuntimeId;

describe("expandProjectRuntimeArgs", () => {
  it("substitutes inside args and leaves Go templates alone", () => {
    expect(
      expandProjectRuntimeArgs(["label=x={projectRoot}", "{{.State.Running}}", "{name}"], {
        projectRoot: "/w/app",
        name: "app",
      }),
    ).toEqual({
      _tag: "Expanded",
      args: ["label=x=/w/app", "{{.State.Running}}", "app"],
    });
  });

  it("reports each missing placeholder once", () => {
    expect(expandProjectRuntimeArgs(["{rowId}", "x{rowId}"], {})).toEqual({
      _tag: "Missing",
      placeholders: ["rowId"],
    });
  });
});

describe("path maps", () => {
  const map = [
    { hostPath: "/Users/me/w", runtimePath: "/work" },
    { hostPath: "/Users/me/w/x", runtimePath: "/work/special/" },
    { hostPath: "/Users/me/b", runtimePath: "/b" },
  ];

  it("rewrites by the longest matching prefix", () => {
    expect(toRuntimePath(map, "/Users/me/w/x/y")).toBe("/work/special/y");
    expect(toRuntimePath(map, "/Users/me/w/z")).toBe("/work/z");
  });

  it("matches whole segments only", () => {
    expect(toRuntimePath(map, "/Users/me/bc")).toBe("/Users/me/bc");
    expect(toHostPath(map, "/bc")).toBe("/bc");
  });

  it("returns the input for an empty or missing map", () => {
    expect(toRuntimePath([], "/a")).toBe("/a");
    expect(toHostPath(undefined, "/a")).toBe("/a");
  });

  it("maps a path there and back", () => {
    expect(toHostPath(map, toRuntimePath(map, "/Users/me/w/z"))).toBe("/Users/me/w/z");
  });

  it("flags relative paths and overlapping host prefixes", () => {
    expect(
      projectRuntimePathMapProblems("R", [{ hostPath: "rel", runtimePath: "/a" }]),
    ).toHaveLength(1);
    expect(
      projectRuntimePathMapProblems("R", [{ hostPath: "/a", runtimePath: "rel" }]),
    ).toHaveLength(1);
    const overlap = projectRuntimePathMapProblems("R", [
      { hostPath: "/w", runtimePath: "/a" },
      { hostPath: "/w/x", runtimePath: "/b" },
    ]);
    expect(overlap).toHaveLength(1);
    expect(overlap[0]).toContain("overlap");
    expect(
      projectRuntimePathMapProblems("R", [
        { hostPath: "/w", runtimePath: "/a" },
        { hostPath: "/v", runtimePath: "/b" },
      ]),
    ).toEqual([]);
  });
});

describe("applyServerSettingsPatch runtimes", () => {
  it("merges runtimes per entry and drops the key once all are removed", () => {
    const withA = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      runtimes: { [runtimeId("a")]: cfg },
    });
    expect(Object.keys(withA.runtimes ?? {})).toEqual(["a"]);

    const withAB = applyServerSettingsPatch(withA, { runtimes: { [runtimeId("b")]: cfg } });
    expect(Object.keys(withAB.runtimes ?? {})).toEqual(["a", "b"]);

    const cleared = applyServerSettingsPatch(withAB, {
      runtimes: { [runtimeId("a")]: null, [runtimeId("b")]: null },
    });
    expect(cleared).not.toHaveProperty("runtimes");
  });

  it("sets and clears runIn", () => {
    const set = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { runIn: "host" });
    expect(set.runIn).toBe("host");
    expect(applyServerSettingsPatch(set, { runIn: null }).runIn ?? null).toBeNull();
  });
});

describe("runIn precedence", () => {
  const projectId = ProjectId.make("project-a");
  const file = parseT3ProjectFile('{"runIn":"host"}');

  it("reads the t3.json value, then a project override, then auto", () => {
    expect(resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file)).toMatchObject({
      settings: { runIn: "host" },
      sources: { runIn: "t3.json" },
    });

    const overridden = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: { [projectId]: { runIn: "dev" } },
    });
    expect(resolveProjectSettings(overridden, projectId, null, file).settings.runIn).toBe("dev");

    expect(
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, null).settings.runIn,
    ).toBe("auto");
  });
});

describe("parseT3ProjectFile with runIn", () => {
  it("keeps scripts next to an unknown runIn value", () => {
    const parsed = parseT3ProjectFile(
      '{"runIn":"anything","scripts":[{"name":"Dev","command":"pnpm dev"}]}',
    );

    expect(parsed?.runIn).toBe("anything");
    expect(parsed?.scripts).toHaveLength(1);
  });
});

describe("isProjectRuntimeRetryableFailure", () => {
  it("is true only for a runtime failure code", () => {
    expect(isProjectRuntimeRetryableFailure({ code: "t3_runtime_exec_failed" })).toBe(true);
    expect(isProjectRuntimeRetryableFailure({ code: "t3_workspace_missing" })).toBe(false);
    expect(isProjectRuntimeRetryableFailure({ code: null })).toBe(false);
    expect(isProjectRuntimeRetryableFailure(null)).toBe(false);
  });
});
