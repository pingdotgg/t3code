import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ContextAgentSettings } from "../settings.ts";
import type { ContextAgentEngineCatalog } from "./status.ts";
import { makeContextAgentTextGeneration } from "./textGeneration.ts";

const settings = Schema.decodeSync(ContextAgentSettings)({ enabled: true });
const catalog: ContextAgentEngineCatalog = new Map([
  [
    "claude-opus-5-5",
    {
      provider: "anthropic",
      model: "claude-opus-5-5",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: ["low", "high"],
    },
  ],
]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Asked {
  readonly path: string;
  readonly body: {
    readonly prompt: string;
    readonly schema: { readonly properties: object };
    readonly model?: object;
    readonly images?: ReadonlyArray<object>;
  };
}

/** The app, answering `POST /api/generation` with `status` and `body`; `asked` keeps each request. */
const app = (status: number, body: object) => {
  const asked: Array<Asked> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const sent = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      asked.push({
        path: new URL(request.url).pathname,
        body: JSON.parse(new TextDecoder().decode(sent)),
      });
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );
  const textGeneration = makeContextAgentTextGeneration({
    settings,
    httpClient: client,
    engineCatalog: () => Effect.succeed(catalog),
    resolveAttachmentPath: (attachment) => `/attachments/${attachment.id}`,
    fileSystem: FileSystem.makeNoop({ readFile: () => Effect.succeed(PNG) }),
  });
  return { textGeneration, asked };
};

const title = (model: string, effort?: string) => ({
  cwd: "/repo",
  message: "The login button does nothing on Safari.",
  modelSelection: {
    instanceId: ProviderInstanceId.make("contextAgent"),
    model,
    ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
  },
});

describe("context-agent text generation", () => {
  it.effect("asks the app for the operation's shape on the thread's engine model", () =>
    Effect.gen(function* () {
      const { textGeneration, asked } = app(200, {
        title: "Fix Safari login",
        needsRefinement: false,
      });
      const generated = yield* textGeneration.generateThreadTitle(title("claude-opus-5-5", "low"));
      assert.deepEqual(generated, { title: "Fix Safari login" });
      assert.strictEqual(asked[0]?.path, "/api/generation");
      assert.include(asked[0]?.body.prompt, "The login button does nothing on Safari.");
      assert.hasAllKeys(asked[0]?.body.schema.properties, ["title", "needsRefinement"]);
      assert.deepEqual(asked[0]?.body.model, {
        provider: "anthropic",
        model: "claude-opus-5-5",
        reasoningEffort: "low",
      });
    }),
  );

  it.effect("leaves the model to the app for a slug the engine does not list", () =>
    Effect.gen(function* () {
      const { textGeneration, asked } = app(200, { branch: "fix-safari-login" });
      yield* textGeneration.generateBranchName(title("default"));
      assert.notProperty(asked[0]?.body, "model");
    }),
  );

  it.effect("sends the image attachments the app takes", () =>
    Effect.gen(function* () {
      const { textGeneration, asked } = app(200, { branch: "fix-safari-login" });
      yield* textGeneration.generateBranchName({
        ...title("default"),
        attachments: [
          { type: "image", id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 8 },
          {
            type: "image",
            id: "huge",
            name: "huge.png",
            mimeType: "image/png",
            sizeBytes: 6 * 1024 * 1024,
          },
        ],
      });
      assert.deepEqual(asked[0]?.body.images, [
        { mimeType: "image/png", data: Buffer.from(PNG).toString("base64") },
      ]);
    }),
  );

  it.effect("tells why the app refused", () =>
    Effect.gen(function* () {
      const signedOut = app(401, { error: "login_required", auth: { _tag: "signed-out" } });
      const refused = yield* Effect.flip(
        signedOut.textGeneration.generateThreadTitle(title("claude-opus-5-5")),
      );
      assert.include(refused.detail, "not signed in");

      const mismatch = app(422, {
        error: "output_schema_mismatch",
        issues: ['#: Instance does not have required property "title".'],
      });
      const misshapen = yield* Effect.flip(
        mismatch.textGeneration.generateThreadTitle(title("claude-opus-5-5")),
      );
      assert.include(misshapen.detail, 'required property "title"');

      // An app from before `/api/generation` does not know the route.
      const older = app(404, {});
      const unknown = yield* Effect.flip(
        older.textGeneration.generateThreadTitle(title("claude-opus-5-5")),
      );
      assert.include(unknown.detail, "Update the app");
    }),
  );

  it.effect("cannot write a review guide, which needs the checkout read", () =>
    Effect.gen(function* () {
      const { textGeneration, asked } = app(200, {});
      const refused = yield* Effect.flip(
        textGeneration.generateReviewGuide({
          cwd: "/scratch",
          projectCwd: "/repo",
          number: 1,
          title: "Fix login",
          description: "",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection: title("default").modelSelection,
        }),
      );
      assert.include(refused.detail, "cannot investigate");
      assert.lengthOf(asked, 0);
    }),
  );
});
