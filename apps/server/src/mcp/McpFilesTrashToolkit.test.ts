import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as FilesTrashActions from "../vanator/files/FilesTrashActions.ts";
import * as NativeTrasher from "../vanator/files/NativeTrasher.ts";
import * as PolicyCheckpoint from "../vanator/policy/PolicyCheckpoint.ts";
import * as VanatorStore from "../vanator/policy/VanatorStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const ENV_ID = EnvironmentId.make("env-files-trash-test");
const THREAD_ID = ThreadId.make("thread-files-trash-test");
const PROJECT_ID = ProjectId.make("project-files-trash-test");
const RUN_ID = RunId.make("run-files-trash-test");
const NODE_ID = NodeId.make("node-files-trash-test");
const PROVIDER_ID = ProviderInstanceId.make("claudeAgent");
const isInvalidParams = Schema.is(McpSchema.InvalidParams);

const HOME_DIR = "C:\\Users\\tester";
const WORKSPACE_ROOT = "C:\\work\\repo";
const EXTRA_ROOT = "D:\\shared\\lib";

const invocation = (options?: {
  readonly capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly outsideClient?: boolean;
  readonly providerInstanceId?: ProviderInstanceId;
}): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV_ID,
  requestNamespace: "provider-session-files-trash-test",
  thread: options?.outsideClient
    ? undefined
    : {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-files-trash-test",
        providerInstanceId: options?.providerInstanceId ?? PROVIDER_ID,
      },
  client: options?.outsideClient
    ? { sessionId: "outside-1", label: "CLI", access: "full-access" }
    : undefined,
  capabilities: new Set(options?.capabilities ?? ["files-trash"]),
  issuedAt: 1,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

function makeHarness(options?: {
  readonly platform?: NodeJS.Platform;
  readonly existingPaths?: ReadonlyArray<string>;
  readonly realPathMap?: Readonly<Record<string, string>>;
  readonly allowAuthorize?: (
    input: PolicyCheckpoint.AuthorizeInput,
    helpers: {
      readonly setRealPath: (target: string, real: string) => void;
    },
  ) => PolicyCheckpoint.AuthorizeResult;
  readonly trashError?: NativeTrasher.NativeTrasherError;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly auditFails?: boolean;
}) {
  return Effect.gen(function* () {
    const existingSet = new Set(
      (
        options?.existingPaths ?? [
          HOME_DIR,
          "C:\\Users",
          "C:\\work",
          WORKSPACE_ROOT,
          `${WORKSPACE_ROOT}\\tmp.txt`,
          `${WORKSPACE_ROOT}\\sub\\old.log`,
          `${EXTRA_ROOT}\\cache.dat`,
          "C:\\temp\\outside.txt",
          "C:\\temp\\other.txt",
        ]
      ).map((entry) => entry.toLowerCase()),
    );
    const realMap = new Map(
      Object.entries(options?.realPathMap ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const trashedCalls = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
    const authorizedInputs = yield* Ref.make<Array<PolicyCheckpoint.AuthorizeInput>>([]);
    const auditedRows = yield* Ref.make<Array<VanatorStore.AppendDesktopActionInput>>([]);
    const driveCheckCalls = yield* Ref.make<Array<ReadonlyArray<string> | undefined>>([]);

    const fsLayer = FileSystem.layerNoop({
      exists: (target) => Effect.succeed(existingSet.has(target.toLowerCase())),
      realPath: (target) => Effect.succeed(realMap.get(target.toLowerCase()) ?? target),
      readLink: () => Effect.fail({ _tag: "PlatformError" } as never),
    });

    const trasherLayer = Layer.mock(NativeTrasher.NativeTrasher)({
      trash: (paths, trashOptions) =>
        Effect.gen(function* () {
          yield* Ref.update(trashedCalls, (list) => [...list, paths]);
          yield* Ref.update(driveCheckCalls, (list) => [...list, trashOptions?.driveCheckPaths]);
          if (options?.trashError !== undefined) {
            return yield* options.trashError;
          }
        }),
    });

    const checkpointLayer = Layer.mock(PolicyCheckpoint.PolicyCheckpoint)({
      authorize: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(authorizedInputs, (list) => [...list, input]);
          return options?.allowAuthorize
            ? options.allowAuthorize(input, {
                setRealPath: (target, real) => {
                  realMap.set(target.toLowerCase(), real);
                },
              })
            : { allowed: true, reason: "Approved by user." };
        }),
    });

    const storeLayer = Layer.mock(VanatorStore.VanatorStore)({
      appendAction: (row) =>
        options?.auditFails === true
          ? Effect.fail(new Error("audit store unavailable") as never)
          : Ref.update(auditedRows, (list) => [...list, row]).pipe(Effect.as({} as never)),
    });

    const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: RUN_ID }),
          projectId: PROJECT_ID,
          providerInstanceId: PROVIDER_ID,
        }),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [
            {
              id: RUN_ID,
              status: "running" as const,
              rootNodeId: NODE_ID,
              providerInstanceId: PROVIDER_ID,
            },
          ],
        } as never),
    });

    const projectLayer = Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome({ workspaceRoot: WORKSPACE_ROOT } as never),
    });

    const workspaceFoldersLayer = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
      forThread: () =>
        Effect.succeed({
          folders: [],
          extraRoots: options?.extraRoots ?? [EXTRA_ROOT],
        }),
    });

    const fullLayer = McpHttpServer.layerFilesTrashToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(threadsLayer),
      Layer.provide(
        Layer.mergeAll(
          fsLayer,
          trasherLayer,
          checkpointLayer,
          storeLayer,
          projectLayer,
          workspaceFoldersLayer,
          Layer.succeed(HostProcess.Platform, options?.platform ?? "win32"),
          Layer.succeed(HostProcess.HomeDirectory, HOME_DIR),
        ),
      ),
    );

    return { fullLayer, trashedCalls, authorizedInputs, auditedRows, driveCheckCalls };
  });
}

const driveLetterVolume = (target: string) => `${target.slice(0, 2).toUpperCase()}\\`;

describe("NativeTrasher", () => {
  it("encodes double-NUL-terminated UTF-16LE buffers for SHFileOperationW", () => {
    const single = NativeTrasher.encodeDoubleNullUtf16(["C:\\temp\\a.txt"]);
    expect(single.toString("utf16le")).toBe("C:\\temp\\a.txt\0\0");

    const multi = NativeTrasher.encodeDoubleNullUtf16(["C:\\temp\\a.txt", "D:\\b.txt"]);
    expect(multi.toString("utf16le")).toBe("C:\\temp\\a.txt\0D:\\b.txt\0\0");

    expect(() => NativeTrasher.encodeDoubleNullUtf16([])).toThrow();
    expect(() => NativeTrasher.encodeDoubleNullUtf16(["C:\\bad\0path"])).toThrow();
  });

  it.effect("returns unsupported_platform on non-Windows hosts", () =>
    Effect.gen(function* () {
      const trasher = yield* NativeTrasher.NativeTrasher;
      const err = yield* trasher.trash(["/tmp/a.txt"]).pipe(Effect.flip);
      expect(err.code).toBe("unsupported_platform");
    }).pipe(
      Effect.provide(
        NativeTrasher.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
        ),
      ),
    ),
  );

  it.effect(
    "refuses non-fixed drives without calling SHFileOperationW so nothing is permanently deleted",
    () =>
      Effect.gen(function* () {
        const checkedDrives: Array<string> = [];
        let shCalls = 0;

        const layer = NativeTrasher.layerWith({
          getVolumePathNameW: driveLetterVolume,
          getDriveTypeW: (rootPath) => {
            checkedDrives.push(rootPath);
            // 3 = DRIVE_FIXED, 2 = DRIVE_REMOVABLE
            return rootPath === "C:\\" ? 3 : 2;
          },
          shFileOperationW: () => {
            shCalls += 1;
            return 0;
          },
        }).pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
          Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
        );

        const err = yield* Effect.gen(function* () {
          const trasher = yield* NativeTrasher.NativeTrasher;
          return yield* trasher.trash(["C:\\temp\\ok.txt", "E:\\usb\\photo.jpg"]).pipe(Effect.flip);
        }).pipe(Effect.provide(layer));

        expect(err.code).toBe("recycle_bin_unavailable");
        expect(err.reason).toContain("E:\\");
        expect(err.reason).toMatch(/Recycle Bin is not available/i);
        expect(err.reason).toMatch(/nothing was deleted/i);
        expect(checkedDrives).toEqual(["C:\\", "E:\\"]);
        expect(shCalls).toBe(0);
      }),
  );

  it.effect("calls SHFileOperationW when all target drives are fixed local disks", () =>
    Effect.gen(function* () {
      const checkedDrives: Array<string> = [];
      let shCalls = 0;

      const layer = NativeTrasher.layerWith({
        getVolumePathNameW: driveLetterVolume,
        getDriveTypeW: (rootPath) => {
          checkedDrives.push(rootPath);
          return 3;
        },
        shFileOperationW: () => {
          shCalls += 1;
          return 0;
        },
      }).pipe(
        Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
        Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
      );

      yield* Effect.gen(function* () {
        const trasher = yield* NativeTrasher.NativeTrasher;
        yield* trasher.trash(["C:\\temp\\a.txt", "c:\\temp\\b.txt"]);
      }).pipe(Effect.provide(layer));

      expect(checkedDrives).toEqual(["C:\\"]);
      expect(shCalls).toBe(1);
    }),
  );

  it.effect("checks the drive type of a volume mounted in a folder, not its host drive", () =>
    Effect.gen(function* () {
      const checkedRoots: Array<string> = [];
      let shCalls = 0;

      const layer = NativeTrasher.layerWith({
        getVolumePathNameW: (target) =>
          target.toLowerCase().startsWith("c:\\mountedusb\\") ? "C:\\MountedUsb\\" : "C:\\",
        getDriveTypeW: (rootPath) => {
          checkedRoots.push(rootPath);
          return rootPath === "C:\\" ? 3 : 2;
        },
        shFileOperationW: () => {
          shCalls += 1;
          return 0;
        },
      }).pipe(
        Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
        Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
      );

      const err = yield* Effect.gen(function* () {
        const trasher = yield* NativeTrasher.NativeTrasher;
        return yield* trasher.trash(["C:\\MountedUsb\\photo.jpg"]).pipe(Effect.flip);
      }).pipe(Effect.provide(layer));

      expect(err.code).toBe("recycle_bin_unavailable");
      expect(checkedRoots).toEqual(["C:\\MountedUsb\\"]);
      expect(shCalls).toBe(0);
    }),
  );
});

describe("McpFilesTrashToolkit", () => {
  it.effect("trashes inside-workspace paths without asking", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({
              name: "files_trash",
              arguments: {
                paths: [`${WORKSPACE_ROOT}\\tmp.txt`, `${EXTRA_ROOT}\\cache.dat`],
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError, textOf(res)).toBe(false);
          expect(res.structuredContent).toEqual({
            trashed: [`${WORKSPACE_ROOT}\\tmp.txt`, `${EXTRA_ROOT}\\cache.dat`],
            approved: false,
          });
          expect(yield* Ref.get(harness.authorizedInputs)).toEqual([]);
          expect(yield* Ref.get(harness.auditedRows)).toEqual([
            expect.objectContaining({
              threadId: THREAD_ID,
              providerInstanceId: PROVIDER_ID,
              tool: "files_trash",
              args: { paths: [`${WORKSPACE_ROOT}\\tmp.txt`, `${EXTRA_ROOT}\\cache.dat`] },
              decision: "allow",
              approver: "policy",
              outcome: "allowed",
            }),
          ]);
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([
            [`${WORKSPACE_ROOT}\\tmp.txt`, `${EXTRA_ROOT}\\cache.dat`],
          ]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("asks before trashing outside-workspace paths and trashes when approved", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        allowAuthorize: () => ({ allowed: true, reason: "Approved by user." }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({
              name: "files_trash",
              arguments: { paths: ["C:\\temp\\outside.txt"] },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError, textOf(res)).toBe(false);
          expect(res.structuredContent).toEqual({
            trashed: ["C:\\temp\\outside.txt"],
            approved: true,
          });
          const authorized = yield* Ref.get(harness.authorizedInputs);
          expect(authorized).toHaveLength(1);
          expect(authorized[0]).toMatchObject({
            tool: "files_trash",
            args: { paths: ["C:\\temp\\outside.txt"] },
            forceAsk: { floorRule: "files_trash_outside_workspace" },
          });
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([["C:\\temp\\outside.txt"]]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("does not trash anything when outside-workspace approval is declined", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        allowAuthorize: () => ({ allowed: false, reason: "Declined by user." }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({
              name: "files_trash",
              arguments: {
                paths: [`${WORKSPACE_ROOT}\\tmp.txt`, "C:\\temp\\outside.txt"],
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError).toBe(true);
          expect(textOf(res)).toContain("Declined by user.");
          expect(yield* Ref.get(harness.authorizedInputs)).toHaveLength(1);
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "includes inside-workspace paths in audit args on mixed calls while keeping card paths outside-only",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          allowAuthorize: () => ({ allowed: true, reason: "Approved by user." }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const res = yield* server
              .callTool({
                name: "files_trash",
                arguments: {
                  paths: [`${WORKSPACE_ROOT}\\tmp.txt`, "C:\\temp\\outside.txt"],
                },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

            expect(res.isError, textOf(res)).toBe(false);
            const authorized = yield* Ref.get(harness.authorizedInputs);
            expect(authorized).toHaveLength(1);
            expect(authorized[0]?.args).toEqual({
              paths: ["C:\\temp\\outside.txt"],
              insidePaths: [`${WORKSPACE_ROOT}\\tmp.txt`],
            });
            expect(yield* Ref.get(harness.trashedCalls)).toEqual([
              [`${WORKSPACE_ROOT}\\tmp.txt`, "C:\\temp\\outside.txt"],
            ]);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("refuses to trash if a path's realPath changes after approval before execution", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        allowAuthorize: (_input, { setRealPath }) => {
          setRealPath("C:\\temp\\outside.txt", "C:\\temp\\other.txt");
          return { allowed: true, reason: "Approved by user." };
        },
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({
              name: "files_trash",
              arguments: { paths: ["C:\\temp\\outside.txt"] },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError).toBe(true);
          expect(textOf(res)).toMatch(/changed after authorization/i);
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "refuses to trash if an inside-workspace path is retargeted to a protected path during approval",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          allowAuthorize: (_input, { setRealPath }) => {
            setRealPath(`${WORKSPACE_ROOT}\\tmp.txt`, HOME_DIR);
            return { allowed: true, reason: "Approved by user." };
          },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const res = yield* server
              .callTool({
                name: "files_trash",
                arguments: {
                  paths: [`${WORKSPACE_ROOT}\\tmp.txt`, "C:\\temp\\outside.txt"],
                },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

            expect(res.isError).toBe(true);
            expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "refuses drive roots, home dir, workspace roots/ancestors, missing, relative, UNC, and wildcard paths without asking or trashing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (paths: ReadonlyArray<string>) =>
              server
                .callTool({ name: "files_trash", arguments: { paths } })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            const rejectedCases: ReadonlyArray<ReadonlyArray<string>> = [
              [],
              ["C:\\"],
              [HOME_DIR],
              ["C:\\Users"],
              [WORKSPACE_ROOT],
              ["C:\\work"],
              ["C:\\temp\\does-not-exist.txt"],
              ["relative\\file.txt"],
              ["C:drive-relative.txt"],
              ["\\\\server\\share\\file.txt"],
              [`${WORKSPACE_ROOT}\\*.txt`],
            ];

            for (const paths of rejectedCases) {
              const res = yield* call(paths);
              expect(res.isError, `Expected failure for ${JSON.stringify(paths)}`).toBe(true);
            }

            expect(yield* Ref.get(harness.authorizedInputs)).toEqual([]);
            expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("returns unsupported_platform on non-Windows without calling native trasher", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ platform: "darwin" });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({
              name: "files_trash",
              arguments: { paths: [`${WORKSPACE_ROOT}\\tmp.txt`] },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError).toBe(true);
          expect(textOf(res)).toContain("only supported on Windows");
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "hides files_trash via EnabledWhen and refuses calls without files-trash capability",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            expect(server.tools).toHaveLength(1);

            const checkVisibility = (
              scope: McpInvocationContext.McpInvocationScope | undefined,
            ) => {
              const eff = Effect.sync(
                () =>
                  server.tools.filter(({ annotations }) => {
                    const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                    return enabledWhen === undefined ? true : enabledWhen(client.initializePayload);
                  }).length,
              );
              return scope === undefined
                ? eff
                : eff.pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
            };

            expect(yield* checkVisibility(undefined)).toBe(0);
            expect(yield* checkVisibility(invocation({ capabilities: ["preview"] }))).toBe(0);
            expect(
              yield* checkVisibility(
                invocation({ capabilities: ["files-trash"], outsideClient: true }),
              ),
            ).toBe(0);
            expect(yield* checkVisibility(invocation({ capabilities: ["files-trash"] }))).toBe(1);

            for (const badScope of [
              invocation({ capabilities: ["preview"] }),
              invocation({ capabilities: ["files-trash"], outsideClient: true }),
            ]) {
              const rejected = yield* server
                .callTool({
                  name: "files_trash",
                  arguments: { paths: [`${WORKSPACE_ROOT}\\tmp.txt`] },
                })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, badScope),
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.flip,
                );
              expect(isInvalidParams(rejected)).toBe(true);

              const directDenied = yield* FilesTrashActions.requireFilesTrashCapability(
                badScope,
              ).pipe(Effect.flip);
              expect(directDenied.code).toBe("capability_denied");
            }
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("hands resolved real paths to the native drive check", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        realPathMap: { [`${WORKSPACE_ROOT}\\tmp.txt`]: `${WORKSPACE_ROOT}\\real\\tmp.txt` },
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({ name: "files_trash", arguments: { paths: [`${WORKSPACE_ROOT}\\tmp.txt`] } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError, textOf(res)).toBe(false);
          expect(yield* Ref.get(harness.driveCheckCalls)).toEqual([
            [`${WORKSPACE_ROOT}\\real\\tmp.txt`],
          ]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("does not trash inside-workspace paths when the audit write fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ auditFails: true });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({ name: "files_trash", arguments: { paths: [`${WORKSPACE_ROOT}\\tmp.txt`] } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          expect(res.isError).toBe(true);
          expect(textOf(res)).toContain("audit store unavailable");
          expect(yield* Ref.get(harness.trashedCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );
});
