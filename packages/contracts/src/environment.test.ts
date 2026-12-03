import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentDescriptor,
  RepositoryIdentityLocator,
  supportsLessonSideChats,
  supportsLessons,
  supportsSideChats,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeLocator = Schema.encodeUnknownSync(RepositoryIdentityLocator);
const decodeLocator = Schema.decodeUnknownSync(RepositoryIdentityLocator);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("side-chat capabilities", () => {
  it("tells T3 Learn side chats from upstream side chats across server versions", () => {
    const cases = [
      { serverVersion: "0.1.6", capabilities: {}, lesson: false, upstream: false },
      { serverVersion: "0.1.6", capabilities: { sideChats: true }, lesson: false, upstream: true },
      // A released T3 Learn server from before `lessonSideChats` meant its own side chats.
      {
        serverVersion: "0.1.3-learn.8",
        capabilities: { sideChats: true },
        lesson: true,
        upstream: false,
      },
      {
        serverVersion: "0.1.6-learn.1",
        capabilities: { sideChats: true, lessonSideChats: true },
        lesson: true,
        upstream: true,
      },
    ] as const;
    for (const { serverVersion, capabilities: advertised, lesson, upstream } of cases) {
      const capabilities = { repositoryIdentity: true, ...advertised };
      expect(supportsLessonSideChats({ serverVersion, capabilities })).toBe(lesson);
      expect(supportsSideChats({ serverVersion, capabilities })).toBe(upstream);
    }
  });
});

describe("lesson capabilities", () => {
  it("offers lessons only on servers that answer lesson.create", () => {
    // 0.1.7-learn.2 has T3 Learn side chats but no lesson.create.
    const old = { repositoryIdentity: true, sideChats: true, lessonSideChats: true };
    expect(supportsLessons({ capabilities: old })).toBe(false);
    expect(supportsLessons({ capabilities: { ...old, knowledgeMap: true } })).toBe(true);
  });
});

describe("RepositoryIdentityLocator", () => {
  it.each(["\u00a0", "contrib\u00a0"])("keeps Git remote name %j intact", (remoteName) => {
    const locator = { source: "git-remote", remoteName, remoteUrl: "https://github.com/a/b.git" };
    expect(encodeLocator(locator)).toEqual(locator);
    expect(decodeLocator(locator)).toEqual(locator);
  });
});
