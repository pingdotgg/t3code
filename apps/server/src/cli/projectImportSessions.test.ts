import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { importSessions } from "./projectImportSessions.ts";
import type { ThreadTools } from "./thread.ts";

const NOW = "2026-12-07T12:00:00.000Z";

const folder = (path: string, title: string, projectId?: string) => ({
  path,
  title,
  ...(projectId === undefined ? {} : { projectId }),
  sources: ["claudeAgent"],
  threadCount: 3,
  lastActiveAt: NOW,
  alreadyImported: projectId !== undefined,
});

/** A server with one project, a folder of conversations and a folder of one-prompt runs. */
function makeServer() {
  const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
  const imported = new Map<string, number>();
  const conversations: Record<string, number> = {
    "/work/app": 1,
    "/work/notes": 2,
    "/work/scripts": 0,
    "/tmp/stay-seated-repo-qvcz5S": 3,
  };
  const roots = new Map([["project-app", "/work/app"]]);
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    switch (tool) {
      case "t3_project_scan_sessions":
        return {
          scannedAt: NOW,
          candidates: [
            folder("/work/app", "app", "project-app"),
            folder("/work/notes", "notes"),
            folder("/work/scripts", "scripts"),
            // A test's scratch clone: conversations, but in a temporary directory.
            folder("/tmp/stay-seated-repo-qvcz5S", "stay-seated-repo-qvcz5S"),
          ],
        };
      case "t3_project_create": {
        const id = `project-${String(args.title)}`;
        roots.set(id, String(args.workspaceRoot));
        return { id };
      }
      case "t3_project_import_sessions": {
        const root =
          typeof args.projectId === "string"
            ? roots.get(args.projectId)!
            : String(args.workspaceRoot);
        const left = (conversations[root] ?? 0) - (imported.get(root) ?? 0);
        if (args.dryRun !== true) imported.set(root, (imported.get(root) ?? 0) + left);
        return { importedCount: left, skippedCount: 0 };
      }
      default:
        throw new Error(`unexpected tool ${tool}`);
    }
  };
  const call = (tool: string, args: Record<string, unknown>, schema: Schema.Decoder<unknown>) => {
    calls.push({ tool, args });
    return Schema.decodeUnknownEffect(schema)(answer(tool, args)).pipe(Effect.orDie);
  };
  return { tools: { call } as unknown as Pick<ThreadTools, "call">, calls, imported };
}

it.effect(
  "--all brings folders without a project in, only those holding conversations outside temporary directories",
  () =>
    Effect.gen(function* () {
      const server = makeServer();
      const targets = [
        { id: ProjectId.make("project-app"), title: "app", workspaceRoot: "/work/app" },
      ];
      const run = Effect.fnUntraced(function* (dryRun: boolean) {
        const lines: Array<string> = [];
        yield* importSessions({
          tools: server.tools,
          targets,
          scanFolders: true,
          all: true,
          dryRun,
          log: (line) => Effect.sync(() => void lines.push(line)),
        });
        return lines;
      });

      assert.deepStrictEqual(yield* run(true), [
        "1\tapp\t/work/app",
        "2\tnotes\t/work/notes\tnew",
        "3 sessions would be imported.",
      ]);
      assert.isFalse(server.calls.some((call) => call.tool === "t3_project_create"));

      assert.deepStrictEqual(yield* run(false), [
        "Imported 1 sessions into app, skipped 0.",
        "Imported 2 sessions into notes (new project), skipped 0.",
      ]);
      assert.deepStrictEqual(
        server.calls.filter((call) => call.tool === "t3_project_create").map((call) => call.args),
        [{ title: "notes", workspaceRoot: "/work/notes", createWorkspaceRootIfMissing: false }],
      );
      assert.strictEqual(server.imported.get("/work/notes"), 2);
    }),
);

it.effect(
  "--top lists each project's most important conversations, with a checkout of its repository under it",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
      const conversations: Record<
        string,
        ReadonlyArray<{
          typedMessageCount: number;
          lastActiveAt: string;
          firstTypedMessage: string;
        }>
      > = {
        "/work/app": [
          {
            typedMessageCount: 4,
            lastActiveAt: "2026-12-05T09:00:00.000Z",
            firstTypedMessage: "Fix the login",
          },
        ],
        "/work/app-clone": [
          {
            typedMessageCount: 9,
            lastActiveAt: "2026-12-01T09:00:00.000Z",
            firstTypedMessage: "Plan the import ranking",
          },
          {
            typedMessageCount: 2,
            lastActiveAt: "2026-12-02T09:00:00.000Z",
            firstTypedMessage: "Rename the button",
          },
        ],
        "/work/notes": [
          {
            typedMessageCount: 3,
            lastActiveAt: "2026-11-20T09:00:00.000Z",
            firstTypedMessage:
              "Write down\n  what the meeting decided about the release, then the open questions",
          },
        ],
      };
      const roots = new Map([["project-app", "/work/app"]]);
      const answer = (tool: string, args: Record<string, unknown>): unknown => {
        switch (tool) {
          case "t3_project_scan_sessions":
            return {
              scannedAt: NOW,
              candidates: [
                folder("/work/app", "app", "project-app"),
                // Another clone of the app's repository, and a folder of another repository.
                { ...folder("/work/app-clone", "app-clone"), repositoryProjectId: "project-app" },
                folder("/work/notes", "notes"),
              ],
            };
          case "t3_project_create": {
            const id = `project-${String(args.title)}`;
            roots.set(id, String(args.workspaceRoot));
            return { id };
          }
          case "t3_project_import_sessions": {
            const root =
              typeof args.projectId === "string"
                ? roots.get(args.projectId)!
                : String(args.workspaceRoot);
            const folders = (args.folders as Array<string> | undefined) ?? [root];
            const found = folders.flatMap((path) =>
              (conversations[path] ?? []).map((conversation) => ({
                folder: path,
                ...conversation,
              })),
            );
            if (typeof args.top !== "number") {
              return { importedCount: found.length, skippedCount: 0 };
            }
            const ranked = found
              .toSorted((left, right) => right.typedMessageCount - left.typedMessageCount)
              .slice(0, args.top);
            return { importedCount: ranked.length, skippedCount: 0, ranked };
          }
          default:
            throw new Error(`unexpected tool ${tool}`);
        }
      };
      const tools = {
        call: (tool: string, args: Record<string, unknown>, schema: Schema.Decoder<unknown>) => {
          calls.push({ tool, args });
          return Schema.decodeUnknownEffect(schema)(answer(tool, args)).pipe(Effect.orDie);
        },
      } as unknown as Pick<ThreadTools, "call">;
      const run = Effect.fnUntraced(function* (input: {
        readonly dryRun: boolean;
        readonly top?: number;
      }) {
        const lines: Array<string> = [];
        yield* importSessions({
          tools,
          targets: [
            { id: ProjectId.make("project-app"), title: "app", workspaceRoot: "/work/app" },
          ],
          scanFolders: true,
          all: true,
          ...input,
          log: (line) => Effect.sync(() => void lines.push(line)),
        });
        return lines;
      });

      assert.deepStrictEqual(yield* run({ dryRun: true }), [
        "1\tapp\t/work/app",
        "  2\tfrom /work/app-clone",
        "1\tnotes\t/work/notes\tnew",
        "4 sessions would be imported.",
      ]);
      assert.deepStrictEqual(yield* run({ dryRun: true, top: 1 }), [
        "1\tapp\t/work/app",
        "  9\t2026-12-01\tPlan the import ranking\tfrom /work/app-clone",
        "1\tnotes\t/work/notes\tnew",
        "  3\t2026-11-20\tWrite down what the meeting decided about the release, then",
        "2 sessions would be imported.",
      ]);
      calls.length = 0;

      assert.deepStrictEqual(yield* run({ dryRun: false, top: 1 }), [
        "Imported 1 sessions into app, skipped 0.",
        "Imported 1 sessions into notes (new project), skipped 0.",
      ]);
      assert.deepStrictEqual(
        calls
          .filter((call) => call.tool === "t3_project_import_sessions" && call.args.dryRun !== true)
          .map((call) => call.args),
        [
          {
            projectId: "project-app",
            includeOlder: true,
            top: 1,
            folders: ["/work/app", "/work/app-clone"],
          },
          { projectId: "project-notes", includeOlder: true, top: 1 },
        ],
      );
      assert.deepStrictEqual(
        calls.filter((call) => call.tool === "t3_project_create").map((call) => call.args.title),
        ["notes"],
      );
    }),
);
