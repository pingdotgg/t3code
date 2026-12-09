import { describe, expect, it } from "@effect/vitest";

import { classifyDeleteCommand } from "./deleteGuard.ts";

const POSIX_CTX = {
  hookCwd: "/workspace/repo",
  roots: ["/workspace/repo"],
  platform: "linux" as const,
  homeDir: "/home/alice",
};

const WIN32_CTX = {
  hookCwd: "C:\\work\\repo",
  roots: ["C:\\work\\repo"],
  platform: "win32" as const,
  homeDir: "C:\\Users\\me",
};

describe("deleteGuard.classifyDeleteCommand", () => {
  describe("non-delete commands return none", () => {
    it.each([
      ["ls -la", POSIX_CTX],
      ["trash-put /tmp/x", POSIX_CTX],
      ["trash /tmp/x", POSIX_CTX],
      ["gio trash /tmp/x", POSIX_CTX],
      ["git status", POSIX_CTX],
      ["git clean -ndx", POSIX_CTX],
      ["echo $(git rev-parse HEAD)", POSIX_CTX],
      ["Remove-Item -WhatIf C:\\Users\\me\\AppData", WIN32_CTX],
      ["node -e \"console.log('hello')\"", POSIX_CTX],
    ] as const)("%s -> none", (command, ctx) => {
      expect(classifyDeleteCommand({ ...ctx, command })).toEqual({ kind: "none" });
    });
  });

  describe("in-workspace literal deletes return allow", () => {
    it.each([
      ["rm -rf node_modules && npm i", POSIX_CTX],
      ["git clean -fdx", POSIX_CTX],
      ["rm /workspace/repo/dist/bundle.js", POSIX_CTX],
      ["rmdir build/tmp", POSIX_CTX],
      ["del /s /q dist\\temp.log", WIN32_CTX],
      ["rd /s /q C:\\WORK\\REPO\\dist", WIN32_CTX],
      ["Remove-Item -Recurse -Force -LiteralPath C:\\work\\repo\\tmp", WIN32_CTX],
      ["cd sub && rm -rf cache", POSIX_CTX],
    ] as const)("%s -> allow", (command, ctx) => {
      expect(classifyDeleteCommand({ ...ctx, command })).toEqual({ kind: "allow" });
    });

    it("allows deletes inside extraRoots", () => {
      expect(
        classifyDeleteCommand({
          ...WIN32_CTX,
          roots: ["C:\\work\\repo", "D:\\shared\\pkg"],
          command: "Remove-Item -Force D:\\shared\\pkg\\old.tmp",
        }),
      ).toEqual({ kind: "allow" });
    });
  });

  describe("outside-workspace, opaque, and dangerous deletes return deny", () => {
    it.each([
      ["rm /tmp/x", POSIX_CTX],
      ["rm ~/x", POSIX_CTX],
      ["rm $HOME/x", POSIX_CTX],
      ['rm "$DIR"', POSIX_CTX],
      ["rm *", POSIX_CTX],
      ["rm file?.txt", POSIX_CTX],
      ["rm [abc].txt", POSIX_CTX],
      ["cd /tmp && rm -rf x", POSIX_CTX],
      ["echo $(rm -rf /)", POSIX_CTX],
      ["echo `rm -rf /tmp/x`", POSIX_CTX],
      ["del /s /q C:\\Windows", WIN32_CTX],
      ["rd /s /q ..\\other", WIN32_CTX],
      ["Remove-Item -Recurse -Force C:\\Users\\me\\AppData", WIN32_CTX],
      ["powershell -EncodedCommand SQBFAFgA", WIN32_CTX],
      ["pwsh -enc SQBFAFgA", WIN32_CTX],
      ["find . -delete", POSIX_CTX],
      ["find . -name '*.tmp' -exec rm {} +", POSIX_CTX],
      ["node -e \"fs.rmSync('/etc')\"", POSIX_CTX],
      ["python3 -c \"import shutil; shutil.rmtree('/tmp/x')\"", POSIX_CTX],
      ["bash -c 'rm -rf /tmp/x'", POSIX_CTX],
      ["sh -c 'rm -rf x'", POSIX_CTX],
      ["cmd /c del /f /q C:\\temp\\x", WIN32_CTX],
      ['powershell -Command "Remove-Item C:\\temp\\x"', WIN32_CTX],
      ["eval 'rm -rf /tmp/x'", POSIX_CTX],
      ["ls | xargs rm -rf", POSIX_CTX],
      ["[System.IO.File]::Delete('C:\\work\\repo\\a.txt')", WIN32_CTX],
      ["[System.IO.Directory]::Delete('C:\\work\\repo\\dir', $true)", WIN32_CTX],
      ["del C:foo.txt", WIN32_CTX],
      ["del %TEMP%\\foo.txt", WIN32_CTX],
      ["rm -rf /workspace/repo", POSIX_CTX],
      ["rm -rf /workspace", POSIX_CTX],
      ["rm -rf /home/alice", POSIX_CTX],
      ["rm -rf /", POSIX_CTX],
      ["rm -rf .", POSIX_CTX],
      ["rm -rf C:\\", WIN32_CTX],
      ["rm -rf C:\\Users\\me", WIN32_CTX],
      ["rm -rf /workspace/repo/ok && rm /tmp/bad", POSIX_CTX],
      ["rm 'unterminated", POSIX_CTX],
      ["rm -rf", POSIX_CTX],
      ["Get-ChildItem | Remove-Item", WIN32_CTX],
    ] as const)("%s -> deny", (command, ctx) => {
      const result = classifyDeleteCommand({ ...ctx, command });
      expect(result.kind).toBe("deny");
    });

    it("denies relative operand when it escapes either hookCwd or thread root", () => {
      const result = classifyDeleteCommand({
        command: "rm -rf ../sibling",
        hookCwd: "/workspace/repo/packages/app",
        roots: ["/workspace/repo"],
        platform: "linux",
        homeDir: "/home/alice",
      });
      expect(result.kind).toBe("deny");
    });

    it("denies git clean outside workspace", () => {
      expect(
        classifyDeleteCommand({
          ...POSIX_CTX,
          command: "cd /tmp && git clean -fdx",
        }).kind,
      ).toBe("deny");

      expect(
        classifyDeleteCommand({
          ...POSIX_CTX,
          command: "git -C /tmp clean -fdx",
        }).kind,
      ).toBe("deny");
    });
  });
});
