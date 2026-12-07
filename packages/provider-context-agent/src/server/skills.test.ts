import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { fetchEngineSkills } from "./skills.ts";

describe("context-agent skills", () => {
  it.effect("lists the app's skills for the folder as T3 skills, each enabled", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const client = HttpClient.make((request) => {
        const url = new URL(request.url);
        asked.push(`${url.pathname}?${url.searchParams.toString()}`);
        const skill = (scope: string, name: string, description: string, directory: string) => ({
          scope,
          name,
          description,
          directory,
          contentHash: "hash",
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              directories: [],
              skills: [
                skill("builtin", "plan", "Plans the work.", "/app/skills/plan"),
                skill("global", "notes", "Writes notes.", "/home/u/.agents/skills/notes"),
                skill("project", "deploy", " ", "/work/.agents/skills/deploy"),
                skill("promoted", "review", "Reviews a change.", ""),
                skill("later", " ", "Nameless.", "/x"),
              ],
              problems: [],
            }),
          ),
        );
      });
      const skills = yield* fetchEngineSkills(client, "http://127.0.0.1:5173/", "/work tree");
      assert.deepStrictEqual(asked, ["/api/projects/skills?folder=%2Fwork+tree"]);
      assert.deepStrictEqual(skills, [
        {
          name: "plan",
          path: "/app/skills/plan",
          enabled: true,
          description: "Plans the work.",
          scope: "system",
        },
        {
          name: "notes",
          path: "/home/u/.agents/skills/notes",
          enabled: true,
          description: "Writes notes.",
          scope: "user",
        },
        { name: "deploy", path: "/work/.agents/skills/deploy", enabled: true, scope: "project" },
        {
          name: "review",
          path: "context-agent://skill/review",
          enabled: true,
          description: "Reviews a change.",
          scope: "project",
        },
      ]);
    }),
  );

  it.effect("fails when the app answers no catalog", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ error: "nope" }, { status: 500 })),
        ),
      );
      const result = yield* Effect.result(fetchEngineSkills(client, "http://app", "/work"));
      assert.strictEqual(result._tag, "Failure");
    }),
  );
});
