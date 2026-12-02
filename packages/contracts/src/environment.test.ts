import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor, RepositoryIdentityLocator } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeDescriptor = Schema.encodeUnknownSync(ExecutionEnvironmentDescriptor);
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
    for (const spaced of [
      { kind: "npm-global", prefix: " /opt/node " },
      { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " },
    ] as const) {
      const withInstallation = {
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      };
      expect(decodeDescriptor(withInstallation).capabilities.serverInstallation).toEqual(spaced);
      expect(encodeDescriptor(withInstallation).capabilities.serverInstallation).toEqual(spaced);
    }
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

describe("RepositoryIdentityLocator", () => {
  it.each(["\u00a0", "contrib\u00a0"])("keeps Git remote name %j intact", (remoteName) => {
    const locator = { source: "git-remote", remoteName, remoteUrl: "https://github.com/a/b.git" };
    expect(encodeLocator(locator)).toEqual(locator);
    expect(decodeLocator(locator)).toEqual(locator);
  });
});
