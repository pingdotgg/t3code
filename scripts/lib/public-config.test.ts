// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
      EXPO_PUBLIC_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });

  it("prefers MNCODE_RELAY_URL and OPENCONNECT_RELAY_URL over legacy relay env vars", () => {
    const repoRoot = makeTemporaryDirectory();
    expect(
      loadRepoEnv({
        baseEnv: {
          MNCODE_RELAY_URL: "https://mncode.example.test",
          OPENCONNECT_RELAY_URL: "https://openconnect.example.test",
          T3CODE_RELAY_URL: "https://legacy.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_RELAY_URL: "https://mncode.example.test",
      VITE_T3CODE_RELAY_URL: "https://mncode.example.test",
      EXPO_PUBLIC_T3CODE_RELAY_URL: "https://mncode.example.test",
    });

    expect(
      loadRepoEnv({
        baseEnv: {
          OPENCONNECT_RELAY_URL: "https://openconnect.example.test",
          VITE_T3CODE_RELAY_URL: "https://vite.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_RELAY_URL: "https://openconnect.example.test",
      VITE_T3CODE_RELAY_URL: "https://openconnect.example.test",
      EXPO_PUBLIC_T3CODE_RELAY_URL: "https://openconnect.example.test",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
