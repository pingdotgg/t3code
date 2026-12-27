import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  IssueAutoFixError,
  IssueAutoFixUpsertRuleInput,
  ISSUE_AUTO_FIX_DEFAULTS,
} from "@t3tools/contracts/issueAutoFix";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { baseDirFlag } from "./config.ts";
import { withServiceRpc } from "./serviceRpc.ts";

const decodeRule = Schema.decodeEffect(IssueAutoFixUpsertRuleInput);
const common = { baseDir: baseDirFlag, json: Flag.Boolean("json").pipe(Flag.withDefault(false)) };
const ruleId = Argument.String("ruleId");
const runId = Argument.String("runId");
const many = (name: string) => Flag.String(name).pipe(Flag.atLeast(0));
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const print = (json: boolean) => (value: unknown) =>
  Console.log(json ? encode(value) : JSON.stringify(value, null, 2));
const connection = (
  flags: Pick<Parameters<typeof withServiceRpc>[0], "baseDir">,
  read = false,
) => ({
  baseDir: flags.baseDir,
  scopes: [read ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope],
  clientLabel: "akcode autofix",
});

const list = Command.make("list", common).pipe(
  Command.withHandler((flags) =>
    withServiceRpc(connection(flags, true), (client) =>
      client[WS_METHODS.issueAutoFixListRules]({}).pipe(Effect.flatMap(print(flags.json))),
    ),
  ),
);
const create = Command.make("create", {
  ...common,
  projectId: Flag.String("project"),
  name: Flag.String("name"),
  titlePrefixes: many("prefix"),
  titleRegex: Flag.optional(Flag.String("title-regex")),
  bodyRegex: Flag.optional(Flag.String("body-regex")),
  requiredLabels: many("label"),
  excludedLabels: many("exclude-label"),
  authors: many("author"),
  allowedEnvironmentIds: many("device"),
  defaultEnvironmentId: Flag.optional(Flag.String("default-device")),
  fallbackEnvironmentIds: many("fallback-device"),
  provider: Flag.optional(Flag.String("provider")),
  model: Flag.optional(Flag.String("model")),
  effort: Flag.optional(Flag.String("effort")),
  noGoal: Flag.Boolean("no-goal").pipe(Flag.withDefault(false)),
  yolo: Flag.Boolean("yolo").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Skip manual testing, deliver, close the issue, clean up and settle."),
  ),
  settle: Flag.Boolean("settle-thread").pipe(Flag.withDefault(false)),
  noPr: Flag.Boolean("no-pr").pipe(Flag.withDefault(false)),
  debounceSeconds: Flag.Int("debounce").pipe(
    Flag.withDefault(ISSUE_AUTO_FIX_DEFAULTS.debounceSeconds),
  ),
  pollIntervalSeconds: Flag.Int("poll").pipe(
    Flag.withDefault(ISSUE_AUTO_FIX_DEFAULTS.pollIntervalSeconds),
  ),
  baseBranch: Flag.String("base-branch").pipe(
    Flag.withDefault(ISSUE_AUTO_FIX_DEFAULTS.workflow.baseBranch),
  ),
  branchPrefix: Flag.String("branch-prefix").pipe(
    Flag.withDefault(ISSUE_AUTO_FIX_DEFAULTS.workflow.branchPrefix),
  ),
  autoMergeOnCiPass: Flag.Boolean("auto-merge").pipe(Flag.withDefault(false)),
  mergeMethod: Flag.Literals("merge-method", ["squash", "merge", "rebase"]).pipe(
    Flag.withDefault("squash"),
  ),
  keepWorktree: Flag.Boolean("keep-worktree").pipe(Flag.withDefault(false)),
  noTiers: Flag.Boolean("no-tiers").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withHandler(
    Effect.fn("cli.autofix.create")(function* (flags) {
      const provider = Option.getOrNull(flags.provider);
      const model = Option.getOrNull(flags.model);
      const effort = Option.getOrNull(flags.effort);
      if ((provider || model || effort) && (!provider || !model))
        return yield* new IssueAutoFixError({
          message: "Specify --provider and --model together.",
        });
      const input = yield* decodeRule({
        defaultEnvironmentId: Option.getOrNull(flags.defaultEnvironmentId),
        fallbackEnvironmentIds: flags.fallbackEnvironmentIds,
        projectId: flags.projectId,
        name: flags.name,
        allowedEnvironmentIds: flags.allowedEnvironmentIds,
        debounceSeconds: flags.debounceSeconds,
        pollIntervalSeconds: flags.pollIntervalSeconds,
        matcher: {
          titlePrefixes: flags.titlePrefixes,
          titleRegex: Option.getOrNull(flags.titleRegex),
          bodyRegex: Option.getOrNull(flags.bodyRegex),
          requiredLabels: flags.requiredLabels,
          excludedLabels: flags.excludedLabels,
          authors: flags.authors,
        },
        workflow: {
          goalMode: !flags.noGoal,
          yoloMode: flags.yolo,
          settleThreadOnDone: flags.yolo || flags.settle,
          openPr: !flags.noPr,
          baseBranch: flags.baseBranch,
          branchPrefix: flags.branchPrefix,
          autoMergeOnCiPass: flags.autoMergeOnCiPass,
          mergeMethod: flags.mergeMethod,
          deleteWorktreeOnMerge: !flags.keepWorktree,
        },
        modelPolicy: {
          useProviderFallbackTiers: !flags.noTiers,
          ...(model && provider
            ? {
                fallbackModelSelection: {
                  instanceId: provider,
                  model,
                  ...(effort ? { options: { reasoningEffort: effort } } : {}),
                },
              }
            : {}),
        },
      });
      yield* withServiceRpc(connection(flags), (client) =>
        client[WS_METHODS.issueAutoFixUpsertRule](input).pipe(Effect.flatMap(print(flags.json))),
      );
    }),
  ),
);

const toggle = <A extends "enable" | "disable">(action: A) =>
  Command.make(action, { ...common, ruleId }).pipe(
    Command.withHandler((flags) =>
      withServiceRpc(connection(flags), (client) =>
        client[WS_METHODS.issueAutoFixSetRuleEnabled]({
          ruleId: flags.ruleId,
          enabled: action === "enable",
        }).pipe(Effect.flatMap(print(flags.json))),
      ),
    ),
  );
const remove = Command.make("delete", { ...common, ruleId }).pipe(
  Command.withHandler((flags) =>
    withServiceRpc(connection(flags), (client) =>
      client[WS_METHODS.issueAutoFixDeleteRule]({ ruleId: flags.ruleId }).pipe(
        Effect.flatMap(print(flags.json)),
      ),
    ),
  ),
);
const test = Command.make("test", { ...common, ruleId }).pipe(
  Command.withHandler((flags) =>
    withServiceRpc(connection(flags, true), (client) =>
      client[WS_METHODS.issueAutoFixTestMatch]({ ruleId: flags.ruleId }).pipe(
        Effect.flatMap(print(flags.json)),
      ),
    ),
  ),
);
const run = Command.make("run", { ...common, ruleId, issueKeys: many("issue") }).pipe(
  Command.withHandler((flags) =>
    withServiceRpc(connection(flags), (client) =>
      (flags.issueKeys.length
        ? client[WS_METHODS.issueAutoFixEnqueueIssues]({
            ruleId: flags.ruleId,
            issueKeys: flags.issueKeys,
            skipDebounce: true,
          })
        : client[WS_METHODS.issueAutoFixTriggerRuleNow]({ ruleId: flags.ruleId })
      ).pipe(Effect.flatMap(print(flags.json))),
    ),
  ),
);
const runs = Command.make("runs", { ...common, rule: Flag.optional(Flag.String("rule")) }).pipe(
  Command.withHandler((flags) =>
    withServiceRpc(connection(flags, true), (client) =>
      client[WS_METHODS.issueAutoFixListRuns](
        Option.isSome(flags.rule) ? { ruleId: flags.rule.value } : {},
      ).pipe(Effect.flatMap(print(flags.json))),
    ),
  ),
);
const control = <A extends "cancel" | "retry">(action: A) =>
  Command.make(action, { ...common, runId }).pipe(
    Command.withHandler((flags) =>
      withServiceRpc(connection(flags), (client) =>
        client[
          action === "cancel" ? WS_METHODS.issueAutoFixCancelRun : WS_METHODS.issueAutoFixRetryRun
        ]({ runId: flags.runId }).pipe(Effect.flatMap(print(flags.json))),
      ),
    ),
  );
export const autofixCommand = Command.make("autofix").pipe(
  Command.withDescription("Manage issue auto-fix rules and runs."),
  Command.withSubcommands([
    list,
    create,
    toggle("enable"),
    toggle("disable"),
    remove,
    test,
    run,
    runs,
    control("cancel"),
    control("retry"),
  ]),
);
