import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  CLAUDE_REAL_PROCESS_PROBE_ENV,
  claudeRealProcessProbeEnabled,
  makeClaudeRealProcessHarness,
} from "./claudeRealProcessHarness.ts";
import { type FakeMessagesRequest, serveFakeMessagesApi } from "./fakeMessagesApi.ts";

const CARD_UPDATED_AT = "2026-12-01T09:30:00.000Z";

const decodeMessagesBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Unknown) })),
);
const decodeSdkPackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);
const decodeHookInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ source: Schema.optional(Schema.String) })),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTokenCount = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ input_tokens: Schema.Int })),
);

// The CLI resends the whole history each turn, so a turn's own delivery is the message holding its prompt.
const turnMessage = (request: FakeMessagesRequest | undefined, prompt: string) =>
  Option.fromUndefinedOr(request).pipe(
    Option.flatMap((found) => decodeMessagesBody(found.body)),
    Option.flatMap(({ messages }) =>
      Option.fromUndefinedOr(
        messages
          .map((message) => JSON.stringify(message))
          .findLast((text) => text.includes(prompt)),
      ),
    ),
  );

it.live.runIf(claudeRealProcessProbeEnabled(process.env))(
  `an app-context card reaches the first model request after /compact (${CLAUDE_REAL_PROCESS_PROBE_ENV}=1)`,
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const nonce = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 12);
      const promptOne = `PROBE-TURN-ONE-${nonce}`;
      const promptTwo = `PROBE-TURN-TWO-${nonce}`;
      const promptThree = `PROBE-TURN-THREE-${nonce}`;
      const card = `PROBE-CARD-${nonce}`;
      const summary = `PROBE-SUMMARY-${nonce}`;
      const appContext = [{ key: "probe_card", text: card, updatedAt: CARD_UPDATED_AT }];

      const markerDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "rucode-claude-probe-hooks-",
      });
      const marker = path.join(markerDir, `session-start-${nonce}.jsonl`);
      const fakeApi = yield* serveFakeMessagesApi();
      const harness = yield* makeClaudeRealProcessHarness({
        fakeApi,
        userSettings: {
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: `{ /bin/cat; echo; } >> '${marker}'` }] },
            ],
          },
        },
      });

      const beforeOne = yield* fakeApi.lastSeq;
      yield* harness.startTurn({ text: promptOne, appContext });
      const markerLines = (yield* fileSystem
        .readFileString(marker)
        .pipe(Effect.orElseSucceed(() => "")))
        .split("\n")
        .filter((line) => line.trim().length > 0);

      const beforeTwo = yield* fakeApi.lastSeq;
      yield* harness.startTurn({ text: promptTwo, appContext });

      yield* fakeApi.setReplyText(summary);
      yield* harness.compact;
      yield* fakeApi.setReplyText("Probe reply.");

      const beforeThree = yield* fakeApi.lastSeq;
      yield* harness.startTurn({ text: promptThree, appContext });

      const [r1] = yield* fakeApi.modelRequestsAfter(beforeOne);
      const [r2] = yield* fakeApi.modelRequestsAfter(beforeTwo);
      const [r3] = yield* fakeApi.modelRequestsAfter(beforeThree);
      const requests = yield* fakeApi.requests;
      const sdkPackage = path.join(
        path.dirname(
          yield* path.fromFileUrl(new URL(import.meta.resolve("@anthropic-ai/claude-agent-sdk"))),
        ),
        "package.json",
      );
      const { version: sdkVersion } = yield* decodeSdkPackage(
        yield* fileSystem.readFileString(sdkPackage),
      );
      const sessionStartSources = yield* Effect.forEach(markerLines, (line) =>
        decodeHookInput(line).pipe(Effect.map(({ source }) => source ?? null)),
      );

      const report = {
        probe: "claude-compaction-app-context",
        cliVersion: harness.cliVersion,
        binaryPath: harness.binaryPath,
        sdkVersion,
        cardInTurnOne: Option.exists(turnMessage(r1, promptOne), (text) => text.includes(card)),
        cardInTurnTwo: Option.exists(turnMessage(r2, promptTwo), (text) => text.includes(card)),
        compactionObserved:
          r3 !== undefined && r3.body.includes(summary) && !r3.body.includes(promptOne),
        cardAfterCompaction: Option.exists(turnMessage(r3, promptThree), (text) =>
          text.includes(card),
        ),
        rejectedCredentials: requests.filter((request) => request.status === 401).length,
        unknownPaths: [
          ...new Set(
            requests.filter((request) => request.status === 404).map((request) => request.path),
          ),
        ],
        userSettingsHookRan: markerLines.length > 0,
        sessionStartSources,
      };
      const reportJson = yield* encodeJson(report);
      yield* Console.log(`claude-compaction-probe: ${reportJson}`);
      const reportPath = (yield* HostProcess.Environment).RUCODE_CLAUDE_PROBE_REPORT;
      if (reportPath) yield* fileSystem.writeFileString(reportPath, `${reportJson}\n`);

      assert.strictEqual(report.rejectedCredentials, 0, "a request carried a foreign credential");
      assert.isTrue(
        report.userSettingsHookRan,
        "the SessionStart hook from userSettings never ran",
      );
      assert.isTrue(report.cardInTurnOne, "turn one's first request did not carry the card");
      assert.isTrue(
        Option.isSome(turnMessage(r2, promptTwo)),
        "turn two's first request did not carry its prompt",
      );
      assert.isFalse(report.cardInTurnTwo, "turn two's first request carried the card again");
      assert.isTrue(report.compactionObserved, "the request after /compact kept the old history");
      assert.isTrue(report.cardAfterCompaction, "the card did not return after /compact");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  300_000,
);

it("only the value 1 opts in to the real-process probe", () => {
  const cases: ReadonlyArray<readonly [string | undefined, boolean]> = [
    [undefined, false],
    ["", false],
    ["0", false],
    ["01", false],
    ["2", false],
    ["true", false],
    ["yes", false],
    [" 1", false],
    ["1 ", false],
    ["1", true],
  ];

  assert.deepStrictEqual(
    cases.map(
      ([value]) =>
        [
          value,
          claudeRealProcessProbeEnabled({ RUCODE_CLAUDE_REAL_PROCESS_PROBE: value }),
        ] as const,
    ),
    cases,
  );
});

const makeSpawnCountingHarness = Effect.gen(function* () {
  const spawned = yield* Ref.make(0);
  const spawner = ChildProcessSpawner.make(() =>
    Ref.update(spawned, (count) => count + 1).pipe(
      Effect.andThen(Effect.die("the test spawner starts nothing")),
    ),
  );
  const attempt = (
    baseUrl: string,
    managedSettings: { readonly directory: string; readonly preferencesPlist: string | undefined },
  ) =>
    makeClaudeRealProcessHarness({
      fakeApi: {
        baseUrl,
        apiKey: "sk-ant-fake-unused",
        requests: Effect.succeed([]),
        modelRequestsAfter: () => Effect.succeed([]),
        lastSeq: Effect.succeed(0),
        setReplyText: () => Effect.void,
      },
      managedSettings,
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      // An existing binary, so only the harness's own checks stand between the call and a spawn.
      Effect.provideService(HostProcess.Environment, {
        RUCODE_CLAUDE_PROBE_BINARY: process.execPath,
      }),
      Effect.exit,
    );
  return { attempt, spawned: Ref.get(spawned) };
});

it.live("the harness refuses a non-127.0.0.1 endpoint before spawning any process", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { attempt, spawned } = yield* makeSpawnCountingHarness;
    const managedSettings = {
      directory: yield* fileSystem.makeTempDirectoryScoped({
        prefix: "rucode-claude-probe-managed-",
      }),
      preferencesPlist: undefined,
    };

    for (const baseUrl of [
      "http://192.0.2.1:9",
      "http://localhost:9",
      "http://127.0.0.1.probe.invalid:9",
    ]) {
      assert.include(
        String(yield* attempt(baseUrl, managedSettings)),
        "must listen on 127.0.0.1",
        baseUrl,
      );
    }
    assert.strictEqual(yield* spawned, 0);

    yield* attempt("http://127.0.0.1:9", managedSettings);
    assert.strictEqual(yield* spawned, 1, "the test spawner never saw a spawn");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("the harness refuses managed settings that could redirect it, before spawning", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attempt, spawned } = yield* makeSpawnCountingHarness;
    const attemptWith = Effect.fnUntraced(function* (
      files: Record<string, string>,
      plistName?: string,
    ) {
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "rucode-claude-probe-managed-",
      });
      yield* fileSystem.makeDirectory(path.join(directory, "managed-settings.d"));
      for (const [name, text] of Object.entries(files)) {
        yield* fileSystem.writeFileString(path.join(directory, name), text);
      }
      return String(
        yield* attempt("http://127.0.0.1:9", {
          directory,
          preferencesPlist: plistName === undefined ? undefined : path.join(directory, plistName),
        }),
      );
    });

    const refused = [
      ["managed-settings.json", `{"env":{"ANTHROPIC_BASE_URL":"secret-value"}}`, "sets env"],
      ["managed-settings.json", `{"apiKeyHelper":"secret-value"}`, "sets apiKeyHelper"],
      ["managed-settings.d/10-extra.json", `{"env":{"A":"secret-value"}}`, "sets env"],
      ["managed-settings.json", "secret-value{", "cannot be parsed"],
    ] as const;
    for (const [file, text, problem] of refused) {
      const message = yield* attemptWith({ [file]: text });
      assert.include(message, file);
      assert.include(message, problem);
      assert.notInclude(message, "secret-value");
    }
    assert.include(
      yield* attemptWith({ "probe.plist": "secret-value" }, "probe.plist"),
      "may redirect the probe",
    );
    assert.strictEqual(yield* spawned, 0);

    yield* attemptWith({
      "managed-settings.json": `{"autoUpdatesChannel":"stable"}`,
      "managed-settings.d/README.md": "not settings",
    });
    assert.strictEqual(yield* spawned, 1, "unrelated keys were refused");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live.runIf(claudeRealProcessProbeEnabled(process.env))(
  "the fake Messages API answers 401 to any credential but its own dummy key",
  () =>
    Effect.gen(function* () {
      const fakeApi = yield* serveFakeMessagesApi({ replyText: "first reply" });
      const http = yield* HttpClient.HttpClient;
      const post = (path: string, headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.post(`${fakeApi.baseUrl}${path}`).pipe(
              HttpClientRequest.setHeaders(headers),
              HttpClientRequest.bodyText(`{"model":"claude-sonnet-4-6"}`, "application/json"),
            ),
          )
          .pipe(
            Effect.flatMap((response) =>
              response.text.pipe(Effect.map((body) => ({ status: response.status, body }))),
            ),
          );
      const own = { "x-api-key": fakeApi.apiKey };

      const foreignKey = yield* post("/v1/messages", { "x-api-key": "sk-ant-api03-real" });
      const bearer = yield* post("/v1/messages", { ...own, authorization: "Bearer oauth" });
      const missing = yield* post("/v1/messages", {});
      const accepted = yield* post("/v1/messages", own);
      yield* fakeApi.setReplyText("second reply");
      const switched = yield* post("/v1/messages", own);
      const unknown = yield* post("/v1/organizations", own);
      const counted = yield* post("/v1/messages/count_tokens", own);
      const { input_tokens: inputTokens } = yield* decodeTokenCount(counted.body);

      assert.deepStrictEqual(
        [foreignKey, bearer, missing, accepted, switched, unknown].map(({ status }) => status),
        [401, 401, 401, 200, 200, 404],
      );
      assert.include(accepted.body, "first reply");
      assert.include(switched.body, "second reply");
      assert.strictEqual(counted.status, 200);
      assert.isAbove(inputTokens, 0);
      assert.isAtMost(inputTokens, 1_000);
      assert.deepStrictEqual(
        (yield* fakeApi.requests).map(({ status, path }) => `${status} ${path}`),
        [
          "401 /v1/messages",
          "401 /v1/messages",
          "401 /v1/messages",
          "200 /v1/messages",
          "200 /v1/messages",
          "404 /v1/organizations",
          "200 /v1/messages/count_tokens",
        ],
      );
      assert.deepStrictEqual(
        (yield* fakeApi.modelRequestsAfter(3)).map(({ seq }) => seq),
        [4, 5],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerUndici),
      ),
    ),
);
