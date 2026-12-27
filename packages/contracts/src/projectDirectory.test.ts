import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  DEFAULT_SERVER_SETTINGS,
  isValidNewProjectsDirectory,
  ServerSettings,
  ServerSettingsPatch,
} from "./index.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("NewProjectsDirectory", () => {
  it("defaults newProjectsDirectory to empty string", () => {
    expect(DEFAULT_SERVER_SETTINGS.newProjectsDirectory).toBe("");
    expect(decodeServerSettings({}).newProjectsDirectory).toBe("");
  });

  it.each([
    "",
    "   ",
    "~",
    "~/codes",
    "~\\projects",
    "/data/projects",
    "  /Users/dev/repos  ",
    "C:\\Projects",
    "D:/Repos",
    "\\\\nas\\share\\projects",
  ])("accepts valid directory path %j", (candidate) => {
    expect(isValidNewProjectsDirectory(candidate)).toBe(true);
    expect(decodeServerSettings({ newProjectsDirectory: candidate }).newProjectsDirectory).toBe(
      candidate.trim(),
    );
    expect(
      decodeServerSettingsPatch({ newProjectsDirectory: candidate }).newProjectsDirectory,
    ).toBe(candidate.trim());
  });

  it.each([
    "foo/bar",
    "projects",
    "./projects",
    "../projects",
    ".",
    "..",
    "C:relative",
    "C:",
    "~alice/code",
    `/${"a".repeat(511)}`,
  ])("rejects relative or unanchored path %j", (candidate) => {
    expect(isValidNewProjectsDirectory(candidate)).toBe(false);
    expect(() => decodeServerSettings({ newProjectsDirectory: candidate })).toThrow();
    expect(() => decodeServerSettingsPatch({ newProjectsDirectory: candidate })).toThrow();
  });

  it("caps addProjectBaseDirectory at 511 characters", () => {
    expect(
      decodeServerSettingsPatch({ addProjectBaseDirectory: `/${"a".repeat(510)}` })
        .addProjectBaseDirectory,
    ).toHaveLength(511);
    expect(() =>
      decodeServerSettingsPatch({ addProjectBaseDirectory: `/${"a".repeat(511)}` }),
    ).toThrow();
  });
});
