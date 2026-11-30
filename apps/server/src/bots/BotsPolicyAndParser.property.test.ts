import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR,
  BOT_HANDLE_PATTERN,
  BOT_MAX_HANDOFF_DEPTH,
  BotId,
  ProjectId,
  ThreadId,
  isRuntimeModeAbove,
  type BotActivityStatus,
  type BotHandoffStatus,
  type BotInboxItemKind,
  type BotInboxItemStatus,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { arb, forAll, type Arbitrary } from "@t3tools/shared/testing/propertyCheck";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as BotConnectedAppsService from "./BotConnectedAppsService.ts";
import {
  assertHumanInitiatedRoutineMutation,
  checkAutonomousRunBudget,
  validateFactoryGrants,
  type BotMutationOrigin,
} from "./BotFactoryPolicy.ts";
import { redactBotSummaryText } from "./BotMemoryService.ts";
import { extractBotMentions, normalizeBotHandle } from "./BotMentionParser.ts";
import {
  deriveBotLiveActivity,
  isActiveHandoffStatus,
  isSilentBotReply,
  isTerminalHandoffStatus,
  transitionBotHandoff,
  transitionBotInboxItem,
  transitionBotLifecycle,
  validateHandoffCreation,
  type ActiveHandoffEdge,
} from "./BotStateMachines.ts";
import * as BotStore from "./BotStore.ts";

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const HANDLE_POOL = [
  "reviewer",
  "deploy_bot",
  "triager-1",
  "qa_agent",
  "hatch",
  "sec-audit",
] as const;

const HIDDEN_HANDLE_POOL = [
  "fenced_secret",
  "tilde_secret",
  "inline_secret",
  "email_domain",
  "double_at_secret",
] as const;

const TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const forAllEffect = <T, E, R>(
  arbitrary: Arbitrary<T>,
  property: (value: T) => Effect.Effect<void, E, R>,
  options: { readonly runs: number; readonly seed: number },
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const inputs: Array<T> = [];
    forAll(
      arbitrary,
      (value) => {
        inputs.push(value);
      },
      options,
    );
    for (const input of inputs) {
      yield* property(input);
    }
  });

function isReachableActive(
  edges: ReadonlyArray<ActiveHandoffEdge>,
  start: BotId,
  target: BotId,
): boolean {
  const visited = new Set<BotId>([start]);
  const queue: Array<BotId> = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of edges) {
      if (!isActiveHandoffStatus(edge.status) || edge.fromBotId !== cur) continue;
      if (edge.toBotId === target) return true;
      if (!visited.has(edge.toBotId)) {
        visited.add(edge.toBotId);
        queue.push(edge.toBotId);
      }
    }
  }
  return false;
}

describe("Bots policy, mention parser, handoff graph, and SSRF invariants (property-based)", () => {
  it("extractBotMentions ignores fenced/inline code, emails, @@, and >32-char handles while staying lowercase and deduplicated", () => {
    const validHandleArb = arb.constantFrom(...HANDLE_POOL);
    const mixedCaseMentionArb = arb.map(
      arb.record({
        handle: validHandleArb,
        uppercaseFirst: arb.boolean(),
        prefix: arb.constantFrom("", " ", "🚀", "(", "[", "\n"),
        suffix: arb.constantFrom("", " ", ",", ".", ")", "]", "!"),
      }),
      ({ handle, uppercaseFirst, prefix, suffix }) => {
        const cased = uppercaseFirst ? `${handle[0]!.toUpperCase()}${handle.slice(1)}` : handle;
        return {
          canonical: handle,
          rendered: `${prefix}@${cased}${suffix}`,
        };
      },
    );

    forAll(
      arb.record({
        mentions: arb.array(mixedCaseMentionArb, { minLength: 0, maxLength: 6 }),
        fenceChar: arb.constantFrom("`", "~"),
        fenceLen: arb.integer(3, 5),
        leadingSpaces: arb.integer(0, 3),
        trailingCloseWs: arb.constantFrom("", " ", "  \t"),
        hiddenFenceHandle: arb.constantFrom(...HIDDEN_HANDLE_POOL),
        hiddenInlineHandle: arb.constantFrom(...HIDDEN_HANDLE_POOL),
        emailLocal: arb.constantFrom("dev", "first.last+tag", "ops_1"),
        emailDomain: arb.constantFrom("example.com", "sub.domain.org", "email_domain.io"),
        doubleAtHandle: arb.constantFrom(...HIDDEN_HANDLE_POOL),
        overlongSuffix: arb.string({
          minLength: 33,
          maxLength: 42,
          alphabet: "abcdefgh0123456789",
        }),
      }),
      (input) => {
        const fence = input.fenceChar.repeat(input.fenceLen);
        const pad = " ".repeat(input.leadingSpaces);
        const fencedBlock = [
          `${pad}${fence}ts`,
          `const x = "@${input.hiddenFenceHandle}";`,
          `@${input.hiddenInlineHandle}`,
          `${pad}${fence}${input.trailingCloseWs}`,
        ].join("\n");

        const doc = [
          `Contact ${input.emailLocal}@${input.emailDomain} or @@${input.doubleAtHandle}.`,
          `Inline \`@${input.hiddenInlineHandle}\` and \`\`@${input.hiddenFenceHandle}\`\`.`,
          fencedBlock,
          `Too long: @${input.overlongSuffix}.`,
          ...input.mentions.map((m) => m.rendered),
        ].join("\n");

        const extracted = extractBotMentions(doc);
        const expectedOrder: Array<string> = [];
        for (const m of input.mentions) {
          if (!expectedOrder.includes(m.canonical)) {
            expectedOrder.push(m.canonical);
          }
        }

        assert.deepEqual(extracted, expectedOrder);
        assert.equal(new Set(extracted).size, extracted.length);
        for (const handle of extracted) {
          assert.equal(handle, handle.toLowerCase());
          assert.isAtMost(handle.length, 32);
          assert.isTrue(BOT_HANDLE_PATTERN.test(handle));
        }
        for (const hidden of HIDDEN_HANDLE_POOL) {
          assert.notInclude(extracted, hidden);
        }
        assert.deepEqual(extractBotMentions(doc), extracted);
      },
      { runs: 250, seed: 0x5001 },
    );
  });

  it("normalizeBotHandle is strictly idempotent and emits only empty string or valid <=32-char handles", () => {
    forAll(
      arb.oneOf(
        arb.unicodeString({ minLength: 0, maxLength: 40 }),
        arb.string({ minLength: 0, maxLength: 64 }),
      ),
      (raw) => {
        const once = normalizeBotHandle(raw);
        const twice = normalizeBotHandle(once);
        assert.equal(twice, once);
        assert.equal(once, once.toLowerCase());
        assert.isAtMost(once.length, 32);
        if (once.length > 0) {
          assert.isTrue(BOT_HANDLE_PATTERN.test(once));
        }
      },
      { runs: 250, seed: 0x5002 },
    );
  });

  it.effect(
    "validateFactoryGrants enforces least-privilege lattice across 200 generated caller/creator/grant combinations",
    () => {
      const p1 = ProjectId.make("proj-1");
      const p2 = ProjectId.make("proj-2");
      const pMissing = ProjectId.make("proj-missing");
      const existingProjectIds = new Set([p1, p2]);

      return forAllEffect(
        arb.record({
          origin: arb.constantFrom<BotMutationOrigin>(
            "human_ui",
            "human_thread",
            "routine_run",
            "bot_handoff",
          ),
          callerMode: arb.constantFrom(...RUNTIME_MODES),
          hasCreator: arb.boolean(),
          creatorCanCreate: arb.boolean(),
          isSelfUpdate: arb.boolean(),
          creatorScopedProjects: arb.constantFrom<ReadonlyArray<ProjectId>>([], [p1], [p1, p2]),
          creatorApps: arb.constantFrom<ReadonlyArray<string>>([], ["github"], ["github", "slack"]),
          creatorBrowserProfile: arb.constantFrom<string | null>(null, "profile-a"),
          grantProjects: arb.constantFrom<ReadonlyArray<ProjectId> | undefined>(
            undefined,
            [],
            [p1],
            [p2],
            [pMissing],
          ),
          grantRoutineProjects: arb.constantFrom<ReadonlyArray<ProjectId> | undefined>(
            undefined,
            [p1],
            [p2],
            [pMissing],
          ),
          grantApps: arb.constantFrom<ReadonlyArray<string> | undefined>(
            undefined,
            [],
            ["github"],
            ["notion"],
          ),
          grantBrowserProfile: arb.constantFrom<string | null | undefined>(
            undefined,
            null,
            "profile-a",
            "profile-evil",
          ),
          grantMode: arb.constantFrom<RuntimeMode | null | undefined>(
            undefined,
            null,
            ...RUNTIME_MODES,
          ),
          grantCanCreateBots: arb.constantFrom<boolean | undefined>(undefined, false, true),
        }),
        (input) =>
          Effect.gen(function* () {
            const creator = input.hasCreator
              ? {
                  assignedProjectIds: input.creatorScopedProjects,
                  connectedAppIds: input.creatorApps,
                  browserProfileId: input.creatorBrowserProfile,
                  canCreateBots: input.creatorCanCreate,
                }
              : null;

            const exit = yield* Effect.exit(
              validateFactoryGrants(
                {
                  origin: input.origin,
                  threadId: ThreadId.make("thread-factory"),
                  threadTitle: "Factory",
                  runtimeMode: input.callerMode,
                  existingProjectIds,
                },
                creator,
                {
                  assignedProjectIds: input.grantProjects,
                  routineProjectIds: input.grantRoutineProjects,
                  connectedAppIds: input.grantApps,
                  browserProfileId: input.grantBrowserProfile,
                  defaultRuntimeMode: input.grantMode,
                  canCreateBots: input.grantCanCreateBots,
                },
                { isSelfUpdate: input.isSelfUpdate },
              ),
            );

            const allProjects = [
              ...(input.grantProjects ?? []),
              ...(input.grantRoutineProjects ?? []),
            ];
            const creatorAppSet = new Set(creator?.connectedAppIds ?? []);
            const shouldFail =
              input.origin === "routine_run" ||
              input.origin === "bot_handoff" ||
              (creator !== null && !input.isSelfUpdate && creator.canCreateBots !== true) ||
              input.grantCanCreateBots === true ||
              (creator !== null &&
                creator.assignedProjectIds.length > 0 &&
                input.grantProjects !== undefined &&
                input.grantProjects.length === 0) ||
              allProjects.some(
                (id) =>
                  !existingProjectIds.has(id) ||
                  (creator !== null &&
                    creator.assignedProjectIds.length > 0 &&
                    !creator.assignedProjectIds.includes(id)),
              ) ||
              (input.grantApps ?? []).some((app) => !creatorAppSet.has(app)) ||
              (input.grantBrowserProfile !== undefined &&
                input.grantBrowserProfile !== null &&
                input.grantBrowserProfile !== creator?.browserProfileId) ||
              (input.grantMode !== undefined &&
                input.grantMode !== null &&
                isRuntimeModeAbove(input.grantMode, input.callerMode));

            assert.equal(Exit.isFailure(exit), shouldFail);
          }),
        { runs: 200, seed: 0x5003 },
      );
    },
  );

  it.effect(
    "checkAutonomousRunBudget and assertHumanInitiatedRoutineMutation enforce strict boundaries",
    () =>
      forAllEffect(
        arb.record({
          origin: arb.constantFrom<BotMutationOrigin>(
            "human_ui",
            "human_thread",
            "routine_run",
            "bot_handoff",
          ),
          runsInPastHour: arb.integer(-1, 60),
          customLimit: arb.constantFrom<number | undefined>(undefined, 0, 1, 5, 30, 50),
        }),
        ({ origin, runsInPastHour, customLimit }) =>
          Effect.gen(function* () {
            const routineExit = yield* Effect.exit(assertHumanInitiatedRoutineMutation(origin));
            assert.equal(
              Exit.isSuccess(routineExit),
              origin === "human_ui" || origin === "human_thread",
            );

            const budgetExit = yield* Effect.exit(
              checkAutonomousRunBudget({
                botId: BotId.make("bot-budget"),
                runsInPastHour,
                maxRunsPerHour: customLimit,
              }),
            );
            const effectiveLimit = customLimit ?? BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR;
            assert.equal(Exit.isFailure(budgetExit), runsInPastHour >= effectiveLimit);
          }),
        { runs: 150, seed: 0x5004 },
      ),
  );

  it("validateHandoffCreation fails closed on self-handoff, depth > max (including >16), and active cycles, while permitting non-active edges", () => {
    const bots = [
      BotId.make("b0"),
      BotId.make("b1"),
      BotId.make("b2"),
      BotId.make("b3"),
      BotId.make("b4"),
    ];
    const statuses: ReadonlyArray<BotHandoffStatus> = [
      "pending",
      "working",
      "completed",
      "failed",
      "cancelled",
    ];
    const edgeArb = arb.record({
      fromBotId: arb.constantFrom(...bots),
      toBotId: arb.constantFrom(...bots),
      status: arb.constantFrom(...statuses),
    });

    forAll(
      arb.record({
        fromBotId: arb.constantFrom(...bots),
        toBotId: arb.constantFrom(...bots),
        depth: arb.oneOf(
          arb.integer(-2, 24),
          arb.constantFrom(
            0,
            1,
            BOT_MAX_HANDOFF_DEPTH,
            BOT_MAX_HANDOFF_DEPTH + 1,
            16,
            17,
            1.5,
            NaN,
          ),
        ),
        existingHandoffs: arb.array(edgeArb, { minLength: 0, maxLength: 10 }),
      }),
      ({ fromBotId, toBotId, depth, existingHandoffs }) => {
        const result = validateHandoffCreation({
          fromBotId,
          toBotId,
          depth,
          existingHandoffs,
        });

        if (fromBotId === toBotId) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) assert.equal(result.failure.reason, "self_handoff");
          return;
        }
        if (!Number.isInteger(depth) || depth < 1 || depth > BOT_MAX_HANDOFF_DEPTH) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) assert.equal(result.failure.reason, "depth_exceeded");
          return;
        }
        const createsCycle = isReachableActive(existingHandoffs, toBotId, fromBotId);
        if (createsCycle) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) assert.equal(result.failure.reason, "cycle_detected");
          return;
        }
        assert.isTrue(Result.isSuccess(result));
      },
      { runs: 250, seed: 0x5005 },
    );
  });

  it("Bot state machines preserve terminal absorption, priority lattice, and silent sentinel rules", () => {
    const kinds: ReadonlyArray<BotInboxItemKind> = [
      "permission_approval",
      "user_question",
      "run_completed",
      "run_failed",
    ];
    const inboxStatuses: ReadonlyArray<BotInboxItemStatus> = [
      "pending",
      "resolved",
      "dismissed",
      "expired",
    ];

    forAll(
      arb.record({
        lifecycle: arb.constantFrom<"active" | "archived">("active", "archived"),
        lifecycleEvent: arb.constantFrom<"archive" | "restore">("archive", "restore"),
        handoffStatus: arb.constantFrom<BotHandoffStatus>(
          "pending",
          "working",
          "completed",
          "failed",
          "cancelled",
        ),
        handoffEvent: arb.constantFrom<"start" | "complete" | "fail" | "cancel">(
          "start",
          "complete",
          "fail",
          "cancel",
        ),
        inboxStatus: arb.constantFrom<BotInboxItemStatus>(...inboxStatuses),
        inboxEvent: arb.constantFrom<"resolve" | "dismiss" | "expire">(
          "resolve",
          "dismiss",
          "expire",
        ),
        inboxItems: arb.array(
          arb.record({
            kind: arb.constantFrom(...kinds),
            status: arb.constantFrom(...inboxStatuses),
            ts: arb.integer(1, 10),
          }),
          { minLength: 0, maxLength: 6 },
        ),
        hasWorkingHandoff: arb.boolean(),
        hasActiveThreadRun: arb.boolean(),
      }),
      (input) => {
        const lc = transitionBotLifecycle(input.lifecycle, { type: input.lifecycleEvent });
        assert.equal(
          Result.isSuccess(lc),
          (input.lifecycle === "active" && input.lifecycleEvent === "archive") ||
            (input.lifecycle === "archived" && input.lifecycleEvent === "restore"),
        );

        const hf = transitionBotHandoff(input.handoffStatus, { type: input.handoffEvent });
        if (isTerminalHandoffStatus(input.handoffStatus)) {
          assert.isTrue(Result.isFailure(hf));
        }

        const ib = transitionBotInboxItem(input.inboxStatus, { type: input.inboxEvent });
        assert.equal(Result.isSuccess(ib), input.inboxStatus === "pending");

        const targetBot = BotId.make("bot-main");
        const otherBot = BotId.make("bot-other");
        const mappedInbox = input.inboxItems.map((item) => ({
          kind: item.kind,
          status: item.status,
          createdAt: `2026-11-01T00:00:${String(item.ts).padStart(2, "0")}.000Z`,
          updatedAt: `2026-11-01T00:00:${String(item.ts).padStart(2, "0")}.000Z`,
        }));
        const activity = deriveBotLiveActivity({
          botId: targetBot,
          inbox: mappedInbox,
          handoffs: input.hasWorkingHandoff
            ? [{ toBotId: targetBot, status: "working" }]
            : [{ toBotId: otherBot, status: "working" }],
          hasActiveThreadRun: input.hasActiveThreadRun,
        });

        const hasApproval = mappedInbox.some(
          (i) => i.status === "pending" && i.kind === "permission_approval",
        );
        const hasQuestion = mappedInbox.some(
          (i) => i.status === "pending" && i.kind === "user_question",
        );
        const isWorking = input.hasActiveThreadRun || input.hasWorkingHandoff;
        const expectedOrder: BotActivityStatus = hasApproval
          ? "needs_approval"
          : hasQuestion
            ? "needs_input"
            : isWorking
              ? "working"
              : activity;
        assert.equal(activity, expectedOrder);
      },
      { runs: 200, seed: 0x5006 },
    );

    forAll(
      arb.record({
        sentinel: arb.constantFrom(
          "no_reply",
          "NO_REPLY",
          "heartbeat_ok",
          "[[no-update]]",
          "[SILENT]",
        ),
        ws: arb.constantFrom("", " ", "\n\t "),
        isRealUpdate: arb.boolean(),
      }),
      ({ sentinel, ws, isRealUpdate }) => {
        if (isRealUpdate) {
          assert.isFalse(isSilentBotReply(`Summary: ${sentinel} completed task.`));
        } else {
          assert.isTrue(isSilentBotReply(`${ws}${sentinel}${ws}`));
          assert.isTrue(isSilentBotReply(null));
          assert.isTrue(isSilentBotReply(undefined));
          assert.isTrue(isSilentBotReply(ws));
        }
      },
      { runs: 150, seed: 0x5007 },
    );
  });

  it("redactBotSummaryText strips provider keys, bearer tokens, env assignments, and URL credentials", () => {
    forAll(
      arb.record({
        randToken: arb.string({ minLength: 24, maxLength: 32, alphabet: TOKEN_ALPHABET }),
        kind: arb.constantFrom("anthropic", "openai", "github", "bearer", "env", "url"),
      }),
      ({ randToken, kind }) => {
        const secret =
          kind === "anthropic"
            ? `sk-ant-api03-${randToken}`
            : kind === "openai"
              ? `sk-proj-${randToken}`
              : kind === "github"
                ? `ghp_${randToken}ABCDEF`
                : kind === "bearer"
                  ? `Authorization: Bearer ${randToken}`
                  : kind === "env"
                    ? `OPENAI_API_KEY=${randToken}`
                    : `https://botuser:${randToken}@mcp.example.com/sse`;

        const redacted = redactBotSummaryText(`Result: ${secret} finished.`);
        assert.notInclude(redacted, randToken);
      },
      { runs: 150, seed: 0x5008 },
    );
  });

  it.effect(
    "BotConnectedAppsService rejects SSRF/cleartext/credentialed URLs, strips query/hash on display, and clears stored secrets on URL change across 120 generated cases",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-ssrf-prop-" });

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
            secretsDir: tmpDir,
            stateDir: tmpDir,
          } as ServerConfig.ServerConfig["Service"]);
          const envLayer = Layer.succeed(HostProcess.Environment, {});
          const deps = Layer.mergeAll(
            sqlite,
            configLayer,
            envLayer,
            NodeCrypto.layer,
            NodeServices.layer,
          );
          const secrets = ServerSecretStore.layer.pipe(Layer.provideMerge(deps));
          const store = BotStore.layer.pipe(Layer.provideMerge(secrets));
          const appLayer = BotConnectedAppsService.layer.pipe(Layer.provideMerge(store));

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const apps = yield* BotConnectedAppsService.BotConnectedAppsService;

            const badUrlArb = arb.oneOf(
              arb.constantFrom(
                "http://mcp.example.com/sse",
                "http://10.0.0.5/mcp",
                "http://192.168.1.10/mcp",
                "ftp://mcp.example.com/sse",
                "file:///etc/passwd",
                "javascript:alert(1)",
                "https://user:pass@mcp.example.com/sse",
                "https://token@mcp.example.com/sse",
                "https://metadata.google.internal/computeMetadata/v1/",
                "https://METADATA.GOOGLE.INTERNAL./v1/",
                "https://metadata.goog/v1",
                "https://instance-data/latest",
                "https://metadata.azure.internal/metadata",
                "https://[::]/mcp",
                "https://[0:0:0:0:0:0:0:0]/mcp",
                "https://[fe80::1]/mcp",
                "https://[fd00:ec2::254]/mcp",
                "https://[ff02::1]/mcp",
                "https://[::ffff:169.254.169.254]/mcp",
                "https://[::ffff:0.0.0.1]/mcp",
                "https://[::ffff:224.0.0.1]/mcp",
              ),
              arb.map(
                arb.record({
                  scheme: arb.constantFrom("http", "https"),
                  third: arb.integer(0, 255),
                  fourth: arb.integer(0, 255),
                }),
                ({ scheme, third, fourth }) => `${scheme}://169.254.${third}.${fourth}/latest`,
              ),
              arb.map(
                arb.record({
                  first: arb.integer(224, 255),
                  last: arb.integer(1, 254),
                }),
                ({ first, last }) => `https://${first}.0.0.${last}/mcp`,
              ),
              arb.map(arb.integer(1, 254), (last) => `https://0.0.0.${last}/mcp`),
            );

            yield* forAllEffect(
              arb.record({
                badUrl: badUrlArb,
                goodSubdomain: arb.string({
                  minLength: 3,
                  maxLength: 10,
                  alphabet: "abcdefghijklmnopqrstuvwxyz0123456789",
                }),
                querySecret: arb.string({
                  minLength: 8,
                  maxLength: 16,
                  alphabet: TOKEN_ALPHABET,
                }),
                loopbackHost: arb.constantFrom("localhost:4100", "127.0.0.1:4100", "[::1]:4100"),
                useLoopbackHttp: arb.boolean(),
                secretA: arb.string({ minLength: 10, maxLength: 18, alphabet: TOKEN_ALPHABET }),
              }),
              ({ badUrl, goodSubdomain, querySecret, loopbackHost, useLoopbackHttp, secretA }) =>
                Effect.gen(function* () {
                  const rejected = yield* Effect.exit(
                    apps.configure({ appId: "ssrf_probe", mcpUrl: badUrl }),
                  );
                  assert.isTrue(Exit.isFailure(rejected), `Expected rejection for ${badUrl}`);

                  const urlA = useLoopbackHttp
                    ? `http://${loopbackHost}/mcp?api_key=${querySecret}#frag`
                    : `https://${goodSubdomain}.example.com/mcp?api_key=${querySecret}#frag`;
                  const expectedDisplayA = useLoopbackHttp
                    ? `http://${loopbackHost}/mcp`
                    : `https://${goodSubdomain}.example.com/mcp`;

                  const configured = yield* apps.configure({
                    appId: "prop_custom",
                    mcpUrl: urlA,
                    secret: secretA,
                  });
                  assert.equal(configured.mcpUrl, expectedDisplayA);
                  assert.isFalse(configured.mcpUrl?.includes(querySecret) ?? false);
                  assert.isTrue(configured.hasSecret);
                  assert.isTrue(yield* apps.hasStoredSecret("prop_custom"));

                  const urlB = `https://${goodSubdomain}-next.example.com/mcp`;
                  const swapped = yield* apps.configure({
                    appId: "prop_custom",
                    mcpUrl: urlB,
                  });
                  assert.equal(swapped.mcpUrl, urlB);
                  assert.isFalse(swapped.hasSecret);
                  assert.isFalse(yield* apps.hasStoredSecret("prop_custom"));

                  const catalog = yield* apps.listCatalog();
                  const entry = catalog.find((item) => item.id === "prop_custom");
                  assert.equal(entry?.mcpUrl, urlB);
                  assert.isFalse(entry?.hasSecret ?? true);
                }),
              { runs: 120, seed: 0x5009 },
            );
          }).pipe(Effect.provide(appLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
