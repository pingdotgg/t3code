import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { listContextAgentConversations } from "./conversations.ts";

const session = (
  id: string,
  fields: {
    readonly title?: string | null;
    readonly importedFrom?: string | null;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
    readonly permissionMode?: string | null;
  } = {},
) => ({
  id,
  projectId: "ignored",
  title: fields.title === undefined ? `Conversation ${id}` : fields.title,
  createdAt: `2026-12-0${id.length}T00:00:00.000Z`,
  agent: null,
  archivedAt: null,
  importedFrom: fields.importedFrom ?? null,
  worktreePath: fields.worktreePath ?? null,
  branch: fields.branch ?? null,
  model: null,
  permissionMode: fields.permissionMode ?? null,
});

const app = (asked: Array<string>) =>
  HttpClient.make((request) => {
    const url = new URL(request.url);
    asked.push(`${url.pathname}${url.search}`);
    const body =
      url.pathname === "/api/projects"
        ? [
            { id: "p1", root: "/work/app", folderMissing: false, permissionMode: "auto" },
            { id: "p2", root: "/gone", folderMissing: true, permissionMode: "full" },
          ]
        : url.searchParams.get("project") === "p1"
          ? [
              session("a"),
              session("bb", { importedFrom: "claude-code" }),
              session("ccc", { title: null }),
              session("dddd", { title: "  " }),
              session("eeeee", {
                worktreePath: "/work/app-wt",
                branch: "feature",
                permissionMode: "supervised",
              }),
            ]
          : [session("never")];
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
  });

describe("context-agent conversations", () => {
  it.effect("lists open conversations T3 can import, with the folder and mode each runs in", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const conversations = yield* listContextAgentConversations(
        app(asked),
        "http://127.0.0.1:5173/",
      );
      // A project whose folder is gone is not asked for its conversations.
      assert.deepStrictEqual(asked, ["/api/projects", "/api/sessions?project=p1"]);
      assert.deepStrictEqual(conversations, [
        {
          sessionId: "a",
          title: "Conversation a",
          folder: "/work/app",
          worktree: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          runtimeMode: "auto",
        },
        {
          sessionId: "eeeee",
          title: "Conversation eeeee",
          folder: "/work/app-wt",
          worktree: { path: "/work/app-wt", branch: "feature" },
          createdAt: "2026-12-05T00:00:00.000Z",
          runtimeMode: "approval-required",
        },
      ]);
    }),
  );

  it.effect("fails when the app does not answer with its projects", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ error: "nope" }, { status: 500 })),
        ),
      );
      const result = yield* Effect.result(listContextAgentConversations(client, "http://app"));
      assert.strictEqual(result._tag, "Failure");
    }),
  );
});
