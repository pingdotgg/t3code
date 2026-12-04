// @effect-diagnostics nodeBuiltinImport:off -- Tests create symlinks, FIFOs, and inspect files under /tmp directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, ThreadId } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { parseAttachmentFileExtension, resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  ingestChatReplyAttachments,
  releaseUnusedChatReplyAttachments,
} from "./ChatReplyAttachments.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
]);
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
);

const withWorkspaceAndConfig = <A, E>(
  run: (ctx: {
    readonly threadId: ThreadId;
    readonly workspaceDir: string;
    readonly tmpSubDir: string;
    readonly attachmentsDir: string;
    readonly stateDir: string;
    readonly secretsDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
    | NodeServices.NodeServices
    | SecureRandom.SecureRandom
  >,
) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chat-att-"));
      const workspaceDir = NodePath.join(base, "workspace");
      const tmpSubDir = NodePath.join(base, "tmp-files");
      await NodeFSP.mkdir(workspaceDir, { recursive: true });
      await NodeFSP.mkdir(tmpSubDir, { recursive: true });
      return { base, workspaceDir, tmpSubDir };
    }),
    ({ base, workspaceDir, tmpSubDir }) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return yield* run({
          threadId: ThreadId.make("thread:chat-att"),
          workspaceDir,
          tmpSubDir,
          attachmentsDir: config.attachmentsDir,
          stateDir: config.stateDir,
          secretsDir: config.secretsDir,
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(base, { prefix: "t3-chat-att-srv-" }),
            Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
    ({ base }) =>
      Effect.promise(() => NodeFSP.rm(base, { recursive: true, force: true })).pipe(Effect.ignore),
  );

it.effect(
  "ingests relative workspace images, /tmp files, and keeps SVGs as type: file with native store ids",
  () =>
    withWorkspaceAndConfig(({ threadId, workspaceDir, tmpSubDir, attachmentsDir }) =>
      Effect.gen(function* () {
        const nestedDir = NodePath.join(workspaceDir, "out");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(nestedDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(nestedDir, "chart.png"), PNG_BYTES);
          await NodeFSP.writeFile(NodePath.join(nestedDir, "diagram.svg"), SVG_BYTES);
          await NodeFSP.writeFile(NodePath.join(tmpSubDir, "report.txt"), "hello report");
        });

        const result = yield* ingestChatReplyAttachments({
          threadId,
          workspaceRoot: workspaceDir,
          paths: ["out/chart.png", "out/diagram.svg", NodePath.join(tmpSubDir, "report.txt")],
        });

        expect(result.attachments).toHaveLength(3);
        const [png, svg, txt] = result.attachments;
        expect(png).toMatchObject({
          type: "image",
          name: "chart.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        });
        expect(parseAttachmentFileExtension(png!.id)).toBeNull();
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: png!.id })).not.toBeNull();

        expect(svg).toMatchObject({
          type: "file",
          name: "diagram.svg",
          mimeType: "image/svg+xml",
          sizeBytes: SVG_BYTES.byteLength,
        });
        expect(parseAttachmentFileExtension(svg!.id)).toBe("svg");
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: svg!.id })).not.toBeNull();

        expect(txt).toMatchObject({
          type: "file",
          name: "report.txt",
          mimeType: "text/plain",
          sizeBytes: "hello report".length,
        });
        expect(parseAttachmentFileExtension(txt!.id)).toBe("txt");
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: txt!.id })).not.toBeNull();

        yield* releaseUnusedChatReplyAttachments(result.writtenPaths, [png!]);
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: png!.id })).not.toBeNull();
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: svg!.id })).toBeNull();
        expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: txt!.id })).toBeNull();
      }),
    ),
);

it.effect(
  "rejects paths outside workspace and /tmp, leaf symlinks, directories, FIFOs, server internal files, empty files, oversized images, and >8 paths",
  () =>
    withWorkspaceAndConfig(
      ({ threadId, workspaceDir, tmpSubDir, attachmentsDir, secretsDir, stateDir }) =>
        Effect.gen(function* () {
          const goodFile = NodePath.join(workspaceDir, "ok.txt");
          const emptyFile = NodePath.join(workspaceDir, "empty.txt");
          const symlinkFile = NodePath.join(workspaceDir, "link.txt");
          const subDir = NodePath.join(workspaceDir, "folder");
          const secretFile = NodePath.join(secretsDir, "token.txt");
          const sqliteFile = NodePath.join(stateDir, "state.sqlite");
          const oversizedPng = NodePath.join(tmpSubDir, "huge.png");

          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(goodFile, "ok");
            await NodeFSP.writeFile(emptyFile, "");
            await NodeFSP.symlink(goodFile, symlinkFile);
            await NodeFSP.mkdir(subDir, { recursive: true });
            await NodeFSP.mkdir(secretsDir, { recursive: true });
            await NodeFSP.writeFile(secretFile, "super-secret");
            await NodeFSP.mkdir(stateDir, { recursive: true });
            await NodeFSP.writeFile(sqliteFile, "sqlite-data");
            const bigBuf = Buffer.alloc(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 16);
            bigBuf.set(PNG_BYTES, 0);
            await NodeFSP.writeFile(oversizedPng, bigBuf);
          });

          const expectRejected = (paths: ReadonlyArray<string>, substring: string) =>
            ingestChatReplyAttachments({
              threadId,
              workspaceRoot: workspaceDir,
              paths,
            }).pipe(
              Effect.flip,
              Effect.tap((error) =>
                Effect.sync(() => {
                  expect(error.message.toLowerCase()).toContain(substring.toLowerCase());
                }),
              ),
            );

          yield* expectRejected(["/etc/hosts"], "workspace or /tmp");
          yield* expectRejected(["link.txt"], "symlink");
          yield* expectRejected(["folder"], "regular file");
          yield* expectRejected([secretFile], "protected server file");
          yield* expectRejected([sqliteFile], "protected server file");
          yield* expectRejected(["empty.txt"], "empty");
          yield* expectRejected([oversizedPng], "10 mib");
          yield* expectRejected(
            Array.from({ length: 9 }, () => "ok.txt"),
            "at most 8",
          );

          if ((yield* HostProcess.Platform) !== "win32") {
            const fifoPath = NodePath.join(tmpSubDir, "named.pipe");
            const mkfifo = NodeChildProcess.spawnSync("mkfifo", [fifoPath]);
            if (mkfifo.status === 0) {
              yield* expectRejected([fifoPath], "regular file");
            }
          }

          yield* expectRejected(["ok.txt", "empty.txt"], "empty");
          const storedEntries = NodeFS.existsSync(attachmentsDir)
            ? NodeFS.readdirSync(attachmentsDir)
            : [];
          expect(storedEntries).toEqual([]);
        }),
    ),
);

it.effect(
  "blocks ancestor-directory symlink swaps (TOCTOU) on Linux /proc/self/fd and portable fallback, and rejects leaf symlinks when O_NOFOLLOW is unavailable",
  () =>
    withWorkspaceAndConfig(({ threadId, workspaceDir, attachmentsDir, secretsDir }) =>
      Effect.gen(function* () {
        const secretFile = NodePath.join(secretsDir, "token.txt");
        const benignDir = NodePath.join(workspaceDir, "benign-dir");
        const subPath = NodePath.join(workspaceDir, "sub");
        const okFile = NodePath.join(workspaceDir, "ok.txt");
        const leafLink = NodePath.join(workspaceDir, "leaf-link.txt");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(secretsDir, { recursive: true });
          await NodeFSP.writeFile(secretFile, "top-secret-token");
          await NodeFSP.mkdir(benignDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(benignDir, "token.txt"), "benign");
          await NodeFSP.writeFile(okFile, "safe-content");
          await NodeFSP.symlink(okFile, leafLink);
        });

        // 1. Ancestor symlink swapped to benign dir right after open, then swapped back before lstat.
        const runAncestorSwapAttack = (fallbackMode: boolean) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await NodeFSP.rm(subPath, { recursive: true, force: true });
              await NodeFSP.symlink(secretsDir, subPath);
            });
            const error = yield* ingestChatReplyAttachments({
              threadId,
              workspaceRoot: workspaceDir,
              paths: ["sub/token.txt"],
              fsOps: {
                ...(fallbackMode ? { readFdKernelPath: async () => null } : {}),
                open: async (filePath, flags) => {
                  const handle = await NodeFSP.open(filePath, flags);
                  // Immediately after opening the secret via sub -> secretsDir, swap sub to a benign dir.
                  if (filePath === NodePath.join(subPath, "token.txt")) {
                    await NodeFSP.unlink(subPath);
                    await NodeFSP.rename(benignDir, subPath);
                  }
                  return handle;
                },
                lstat: async (filePath) => {
                  // Before verifying the leaf path, swap sub back to secretsDir so naive lstat would match (dev, ino).
                  if (filePath === NodePath.join(subPath, "token.txt")) {
                    const current = await NodeFSP.lstat(subPath).catch(() => null);
                    if (current !== null && current.isDirectory()) {
                      await NodeFSP.rename(subPath, benignDir);
                      await NodeFSP.symlink(secretsDir, subPath);
                    }
                  }
                  return NodeFSP.lstat(filePath);
                },
              },
            }).pipe(Effect.flip);

            // Restore benignDir if still sitting at subPath.
            yield* Effect.promise(async () => {
              const current = await NodeFSP.lstat(subPath).catch(() => null);
              if (current?.isDirectory()) {
                await NodeFSP.rename(subPath, benignDir);
              } else {
                await NodeFSP.rm(subPath, { recursive: true, force: true });
              }
            });
            return error;
          });

        const platform = yield* HostProcess.Platform;
        if (platform === "linux") {
          const linuxSwapError = yield* runAncestorSwapAttack(false);
          expect(linuxSwapError.message.toLowerCase()).toContain("protected server file");
        }

        const fallbackSwapError = yield* runAncestorSwapAttack(true);
        expect(fallbackSwapError.message.toLowerCase()).toMatch(/symlink|changed while opening/);

        // 1b. Execute-only (--x) ancestor directory and POSIX literal backslash dir name work under fallback mode.
        if (platform !== "win32") {
          const execOnlyDir = NodePath.join(workspaceDir, "exec-only");
          const execOnlyFile = NodePath.join(execOnlyDir, "note.txt");
          const backslashDir = NodePath.join(workspaceDir, "dir\\with\\slash");
          const backslashFile = NodePath.join(backslashDir, "note.txt");
          yield* Effect.acquireUseRelease(
            Effect.promise(async () => {
              await NodeFSP.mkdir(execOnlyDir, { recursive: true });
              await NodeFSP.writeFile(execOnlyFile, "ok-exec-only");
              await NodeFSP.chmod(execOnlyDir, 0o111);
              await NodeFSP.mkdir(backslashDir, { recursive: true });
              await NodeFSP.writeFile(backslashFile, "ok-backslash");
            }),
            () =>
              Effect.gen(function* () {
                const res = yield* ingestChatReplyAttachments({
                  threadId,
                  workspaceRoot: workspaceDir,
                  paths: ["exec-only/note.txt", "dir\\with\\slash/note.txt"],
                  fsOps: { readFdKernelPath: async () => null },
                });
                expect(res.attachments).toHaveLength(2);
                yield* releaseUnusedChatReplyAttachments(res.writtenPaths, []);
              }),
            () =>
              Effect.promise(() => NodeFSP.chmod(execOnlyDir, 0o755).catch(() => undefined)).pipe(
                Effect.ignore,
              ),
          );
        }

        // 2. Simulated Windows (O_NOFOLLOW absent): rejects pre-existing leaf symlink and post-lstat leaf symlink swap.
        const winLeafError = yield* ingestChatReplyAttachments({
          threadId,
          workspaceRoot: workspaceDir,
          paths: ["leaf-link.txt"],
          fsOps: {
            hasNoFollow: false,
            readFdKernelPath: async () => null,
          },
        }).pipe(Effect.flip);
        expect(winLeafError.message.toLowerCase()).toContain("symlink");

        const racedLeaf = NodePath.join(workspaceDir, "raced-leaf.txt");
        yield* Effect.promise(() => NodeFSP.writeFile(racedLeaf, "initial"));
        let lstatCount = 0;
        const winRacedLeafError = yield* ingestChatReplyAttachments({
          threadId,
          workspaceRoot: workspaceDir,
          paths: ["raced-leaf.txt"],
          fsOps: {
            hasNoFollow: false,
            readFdKernelPath: async () => null,
            lstat: async (filePath) => {
              const stat = await NodeFSP.lstat(filePath);
              if (filePath === racedLeaf && lstatCount === 0) {
                lstatCount += 1;
                await NodeFSP.unlink(racedLeaf);
                await NodeFSP.symlink(okFile, racedLeaf);
              }
              return stat;
            },
          },
        }).pipe(Effect.flip);
        expect(winRacedLeafError.message.toLowerCase()).toContain("symlink");

        // 3. Regular file succeeds cleanly under portable/Windows fallback mode.
        const portableResult = yield* ingestChatReplyAttachments({
          threadId,
          workspaceRoot: workspaceDir,
          paths: ["ok.txt"],
          fsOps: {
            hasNoFollow: false,
            readFdKernelPath: async () => null,
          },
        });
        expect(portableResult.attachments).toHaveLength(1);
        expect(portableResult.attachments[0]?.name).toBe("ok.txt");
        yield* releaseUnusedChatReplyAttachments(portableResult.writtenPaths, []);

        const storedEntries = NodeFS.existsSync(attachmentsDir)
          ? NodeFS.readdirSync(attachmentsDir)
          : [];
        expect(storedEntries).toEqual([]);
      }),
    ),
);
