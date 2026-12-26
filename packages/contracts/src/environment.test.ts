import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor, repositoryGroupingDisplayNameOf } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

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

// regression: #20226
it.each([
  { remoteUrl: undefined, label: "team/app" },
  { remoteUrl: "https://code.example.test/gitlab/tools/app.git", label: "tools/app" },
  // Neither an SSH remote nor another server has this server's path, so this `gitlab` is a group.
  { remoteUrl: "ssh://git@code.example.test/gitlab/tools/app.git", label: "gitlab/tools/app" },
  { remoteUrl: "https://gitlab.com/gitlab/tools/app.git", label: "gitlab/tools/app" },
])("names the repository of $remoteUrl as its server does", ({ remoteUrl, label }) => {
  expect(
    repositoryGroupingDisplayNameOf({
      canonicalKey: "code.example.test/team/app",
      locator: {
        source: "git-remote",
        remoteName: "upstream",
        remoteUrl: "git@code.example.test:team/app.git",
      },
      displayName: "gitlab/team/app",
      serverPath: "gitlab",
      ...(remoteUrl
        ? {
            origin: {
              canonicalKey: `${new URL(remoteUrl).host}/gitlab/tools/app`,
              remoteUrl,
              displayName: "gitlab/tools/app",
            },
          }
        : {}),
    }),
  ).toBe(label);
});
