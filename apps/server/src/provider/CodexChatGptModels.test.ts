import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import { chatGptModels } from "./CodexChatGptModels.ts";

it.effect("offers only models listed by both the selected ChatGPT profile and Codex", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        assert.strictEqual(request.url, "https://api.openai.com/v1/models");
        assert.deepEqual(UrlParams.getAll(request.urlParams, "client_version"), ["1.2.3"]);
        const models =
          request.headers.authorization === "Bearer account-a"
            ? [
                { slug: "new", display_name: "Needs a newer CLI", visibility: "list" },
                { slug: "second", display_name: "Second", visibility: "list" },
                { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
                { slug: "first", display_name: "First", visibility: "list" },
              ]
            : [{ slug: "other", display_name: "Other", visibility: "list" }];
        return HttpClientResponse.fromWeb(request, Response.json({ models }));
      }),
    );
    const native = ["first", "second", "other", "hidden"].map((slug) => ({
      slug,
      name: "Cached",
      isCustom: false,
      capabilities: { optionDescriptors: [] },
    }));
    const list = (token: string) =>
      chatGptModels(token, native, "1.2.3").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
    const a = yield* list("account-a");
    assert.deepEqual(
      a.map((model) => [model.slug, model.name]),
      [
        ["second", "Second"],
        ["first", "First"],
      ],
    );
    assert.deepEqual(a[1]!.capabilities, native[0]!.capabilities);
    assert.deepEqual(
      (yield* list("account-b")).map((model) => model.slug),
      ["other"],
    );
  }),
);
