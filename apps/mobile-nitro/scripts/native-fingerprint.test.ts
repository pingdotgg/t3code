// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway checkout on disk.
/// <reference types="node" />

import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { nativeFingerprint } from "./native-fingerprint.ts";

it("changes only for the platform whose native inputs changed", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-fingerprint-"));
  const write = (file: string, contents: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, file), contents);
  };
  const both = () => [nativeFingerprint("ios", repo), nativeFingerprint("android", repo)];
  try {
    write("pnpm-lock.yaml", "nitro-ui-core@0.3.0\neffect@4.2.0\n");
    write(".gitignore", "build/\n");
    write("apps/mobile-nitro/app.json", "{}");
    write("apps/mobile-nitro/src/App.tsx", "one");
    write("apps/mobile-nitro/ios/AppDelegate.swift", "one");
    write("apps/mobile-nitro/android/app/Main.kt", "one");
    write("apps/mobile-nitro/Modules/Kit/ios/Kit.swift", "one");
    write("apps/mobile-nitro/Modules/Kit/src/Kit.nitro.ts", "one");
    // A module that links a source kept in apps/mobile, as T3Terminal does.
    write("apps/mobile/modules/terminal/Terminal.swift", "one");
    NodeFS.symlinkSync(
      "../../../mobile/modules/terminal",
      NodePath.join(repo, "apps/mobile-nitro/Modules/Kit/core"),
    );
    NodeChildProcess.execFileSync("git", ["init", "--quiet"], { cwd: repo });
    const [ios, android] = both();

    write("apps/mobile-nitro/src/App.tsx", "two");
    write("pnpm-lock.yaml", "nitro-ui-core@0.3.0\neffect@4.3.0\n");
    write("apps/mobile-nitro/ios/build/Debug.o", "ignored");
    // Untracked and not ignored: an Xcode build creates it.
    write("apps/mobile-nitro/ios/App.xcodeproj/project.xcworkspace/Package.resolved", "{}");
    assert.deepStrictEqual(both(), [ios, android], "JavaScript, other packages, build output");

    write("apps/mobile-nitro/Modules/Kit/ios/Kit.swift", "two");
    const [iosEdited] = both();
    assert.notStrictEqual(iosEdited, ios);
    assert.deepStrictEqual(both(), [iosEdited, android], "a module's iOS source");

    write("apps/mobile/modules/terminal/Terminal.swift", "two");
    const androidLinked = nativeFingerprint("android", repo);
    assert.notStrictEqual(androidLinked, android, "a linked source");

    write("apps/mobile-nitro/src/ui/icons/send.svg", "<svg/>");
    assert.notStrictEqual(nativeFingerprint("android", repo), androidLinked, "an imported SVG");

    write("apps/mobile-nitro/Modules/Kit/src/Kit.nitro.ts", "two");
    write("pnpm-lock.yaml", "nitro-ui-core@0.4.0\neffect@4.3.0\n");
    assert.notStrictEqual(nativeFingerprint("ios", repo), iosEdited, "a spec and a Nitro UI bump");

    const beforeChipIcon = both();
    write("apps/mobile/assets/context-chip-icons/bot.png", "one");
    const afterChipIcon = both();
    assert.notStrictEqual(afterChipIcon[0], beforeChipIcon[0], "a context-chip icon on iOS");
    assert.notStrictEqual(afterChipIcon[1], beforeChipIcon[1], "a context-chip icon on Android");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});
