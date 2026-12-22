import {
  DaxiangApprovalError,
  isMeituanServiceEnabled,
  type DaxiangApprovalMutation,
  type DaxiangApprovalMutationResult,
  type DaxiangApprovalRecord,
  type DaxiangApprovalState,
  type DaxiangApprovalStatus,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { parseSemver } from "@t3tools/shared/semver";
import { resolveMis } from "@t3tools/source-control-meituan/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { makeSkillInstallerNode } from "../skills/skillInstallerNode.ts";
import { findModernNpm } from "../sourceControl/meituanNpm.ts";
import * as DaxiangMessages from "./DaxiangMessageService.ts";
import * as Executor from "./DaxiangApprovalExecutor.ts";
import { prepareEnhancedDumboWeb } from "./dumboWebEnhancement.ts";
import {
  approvalMessageKey,
  approvalWatchSettingsKey,
  autoApprovalDedupeKey,
  boundedAdd,
  isProductionMcmTarget,
  isSelfAuthoredApprovalEvent,
  manualApprovalOutcome,
  shouldHandleMessageOutcome,
  shouldRememberApprovalOutcome,
  shouldReplyToSender,
} from "./daxiangApprovalState.ts";
import {
  approvalTargetLabel,
  extractApprovalTargets,
  isDirectAutoApproveKind,
  type ParsedApprovalTarget,
} from "./daxiangApprovalLinks.ts";

const EMPTY_STATE: DaxiangApprovalState = {
  status: "disabled",
  enhancementFailed: false,
  loggedIn: false,
  uid: null,
  expiresAt: null,
  error: null,
  records: [],
};
const DumboStatus = Schema.Struct({
  loggedIn: Schema.optional(Schema.Boolean),
  uid: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
});
const DumboWatchMessage = Schema.Struct({
  event: Schema.String,
  msgId: Schema.optional(Schema.String),
  msgUuid: Schema.optional(Schema.String),
  cts: Schema.optional(Schema.Number),
  sessionType: Schema.String,
  sessionId: Schema.String,
  fromName: Schema.optional(Schema.String),
  fromUid: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  body: Schema.optional(Schema.Unknown),
  extension: Schema.optional(Schema.Unknown),
});
type DumboWatchMessage = typeof DumboWatchMessage.Type;

const decodeStatus = Schema.decodeEffect(Schema.fromJsonString(DumboStatus));
const decodeWatchMessage = Schema.decodeEffect(Schema.fromJsonString(DumboWatchMessage));
const isDaxiangApprovalError = Schema.is(DaxiangApprovalError);

export class DaxiangApprovalService extends Context.Service<
  DaxiangApprovalService,
  {
    readonly subscribe: (
      includeKms?: boolean,
    ) => Stream.Stream<DaxiangApprovalState, DaxiangApprovalError>;
    readonly mutate: (
      input: DaxiangApprovalMutation,
      sessionId: string,
    ) => Effect.Effect<DaxiangApprovalMutationResult, DaxiangApprovalError>;
    readonly start: Effect.Effect<void, DaxiangApprovalError>;
  }
>()("t3/communication/DaxiangApprovalService") {}

interface CliInvocation {
  readonly command: string;
  readonly prefix: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
}

function cliError(reason: DaxiangApprovalError["reason"], detail: string) {
  return new DaxiangApprovalError({ reason, detail: detail.slice(0, 500) });
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const meituanOidc = yield* MeituanOidcService;
  const executor = yield* Executor.DaxiangApprovalExecutor;
  const runner = yield* ProcessRunner.ProcessRunner;
  const launcher = yield* ExternalLauncher.ExternalLauncher;
  const messages = yield* DaxiangMessages.DaxiangMessageService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const browser = yield* ServerBrowser.ServerBrowser;
  const loginLock = yield* Semaphore.make(1);
  let loginSession:
    | {
        threadId: string;
        tabId: string;
        port: number;
        sessionId: string;
        scope: Scope.Closeable;
        done: Deferred.Deferred<void>;
      }
    | undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const skillInstallerNode = yield* makeSkillInstallerNode;
  const state = yield* SubscriptionRef.make<DaxiangApprovalState>(EMPTY_STATE);
  const reconcileLock = yield* Semaphore.make(1);
  const handledTargets = new Set<string>();
  const handledMessages = new Set<string>();
  let anonymousMessageSequence = 0;
  let watchFiber: Fiber.Fiber<void, never> | undefined;
  const delayedMcmApprovals = yield* FiberMap.make<string>();

  const publishStatus = (status: DaxiangApprovalStatus, error: string | null = null) =>
    SubscriptionRef.update(state, (current) => ({ ...current, status, error }));
  const publishCredentials = (input: {
    readonly loggedIn: boolean;
    readonly uid?: string | undefined;
    readonly expiresAt?: string | null | undefined;
  }) =>
    SubscriptionRef.update(state, (current) => ({
      ...current,
      loggedIn: input.loggedIn,
      uid: input.uid === undefined ? current.uid : input.uid,
      expiresAt: input.expiresAt === undefined ? current.expiresAt : input.expiresAt,
    }));

  const resolveInvocation = Effect.fn("DaxiangApprovalService.resolveInvocation")(
    function* () {
      const nodeVersion = (node: string, env?: NodeJS.ProcessEnv) =>
        runner
          .run({
            command: node,
            args: ["--version"],
            cwd: config.cwd,
            timeout: "2 seconds",
            ...(env ? { env } : {}),
          })
          .pipe(
            Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
            Effect.orElseSucceed(() => ""),
          );
      const npm = yield* findModernNpm(hostEnv, nodeVersion);
      const env = { ...hostEnv, ...npm?.env };
      const executable = yield* resolveCommandPath("dumbo-web", { env }).pipe(
        Effect.mapError(() =>
          cliError("missing_cli", "dumbo-web is not installed on this server."),
        ),
      );
      if (!executable) {
        return yield* cliError("missing_cli", "dumbo-web is not installed on this server.");
      }
      const invocation = yield* Effect.gen(function* () {
        const script = yield* fs.realPath(executable);
        if (npm && /\.[cm]?js$/u.test(script)) {
          return { command: npm.node, args: [script], env, version: npm.nodeVersion };
        }
        const fallback = yield* skillInstallerNode(executable, [], env);
        if (fallback) {
          return { ...fallback, version: yield* nodeVersion(fallback.node, fallback.env) };
        }
      }).pipe(
        Effect.mapError(() =>
          cliError("missing_cli", "dumbo-web requires Node.js 20 or newer on this server."),
        ),
      );
      const version = invocation ? parseSemver(invocation.version) : null;
      const enableWebSocket =
        version?.major === 21 || (version?.major === 20 && version.minor >= 10);
      const invocationEnv = enableWebSocket
        ? {
            ...invocation?.env,
            NODE_OPTIONS: [hostEnv.NODE_OPTIONS, "--experimental-websocket"]
              .filter(Boolean)
              .join(" "),
          }
        : invocation?.env;
      return {
        command: invocation?.command ?? executable,
        prefix: invocation?.args ?? [],
        ...(invocationEnv ? { env: invocationEnv } : {}),
      } satisfies CliInvocation;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  );

  const runDumbo = Effect.fn("DaxiangApprovalService.runDumbo")(function* (
    args: ReadonlyArray<string>,
    timeout: "20 seconds" | "45 seconds" = "20 seconds",
  ) {
    const invocation = yield* resolveInvocation();
    const result = yield* runner
      .run({
        command: invocation.command,
        args: [...invocation.prefix, ...args],
        cwd: config.cwd,
        timeout,
        maxOutputBytes: 1_000_000,
        outputMode: "truncate",
        ...(invocation.env ? { env: invocation.env } : {}),
      })
      .pipe(
        Effect.mapError(() =>
          cliError("process_failed", "Could not run dumbo-web on this server."),
        ),
      );
    if (result.code !== 0 || result.timedOut) {
      const detail = result.stderr.trim() || result.stdout.trim();
      return yield* cliError(
        /not logged in|run `dumbo-web login`|missing cookies/iu.test(detail)
          ? "login_failed"
          : "process_failed",
        detail || "dumbo-web did not complete the operation.",
      );
    }
    return result.stdout;
  });

  const appendRecord = Effect.fn("DaxiangApprovalService.appendRecord")(function* (
    record: DaxiangApprovalRecord,
  ) {
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      records: [record, ...current.records.filter((entry) => entry.id !== record.id)].slice(0, 50),
    }));
  });

  const notifyOwner = Effect.fn("DaxiangApprovalService.notifyOwner")(function* (
    saved: ServerSettings,
    target: ParsedApprovalTarget,
    detail: string,
  ) {
    const oidcMis = yield* meituanOidc.readStatus.pipe(
      Effect.map((snapshot) => snapshot.mis),
      Effect.orElseSucceed(() => null),
    );
    const mis = resolveMis(saved.sourceControlHosts.meituan, oidcMis);
    if (!saved.daxiang.clientId.trim() || !saved.daxiang.clientSecret || !mis) {
      return "not_configured" as const;
    }
    return yield* messages
      .sendLink({
        recipients: [mis],
        title: `审批提醒：${approvalTargetLabel(target)}`,
        description: detail,
        url: target.url,
      })
      .pipe(
        Effect.map((result): "sent" | "failed" | "unknown" => {
          if (result.recipients.some((recipient) => recipient.status === "sent")) return "sent";
          if (result.recipients.some((recipient) => recipient.status === "unknown")) {
            return "unknown";
          }
          return "failed";
        }),
        Effect.orElseSucceed(() => "failed" as const),
      );
  });

  const replyToSender = Effect.fn("DaxiangApprovalService.replyToSender")(function* (
    event: DumboWatchMessage,
    text: string,
  ) {
    if (
      (event.sessionType !== "chat" && event.sessionType !== "groupchat") ||
      !event.msgId ||
      !event.sessionId
    )
      return;
    yield* runDumbo(
      [
        "reply",
        "--session-id",
        event.sessionId,
        "--type",
        event.sessionType,
        "--message-id",
        event.msgId,
        "--text",
        text.slice(0, 1000),
        "--confirm-send",
      ],
      "45 seconds",
    ).pipe(Effect.ignoreCause({ log: true }));
  });

  const handleManualTarget = Effect.fn("DaxiangApprovalService.handleManualTarget")(function* (
    saved: ServerSettings,
    target: ParsedApprovalTarget,
    event: DumboWatchMessage,
    messageKey: string,
  ) {
    const monitor = saved.daxiang.approvalMonitor;
    let browserOpened = false;
    let openError: string | null = null;
    if (monitor.autoOpenUnsupportedInBrowser) {
      browserOpened = yield* launcher.launchBrowser(target.url).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.succeed(((openError = error.message.slice(0, 300)), false))),
      );
    }
    const autoKind = isDirectAutoApproveKind(target.kind);
    const autoDisabled = autoKind
      ? target.kind === "pr"
        ? !monitor.autoApprovePullRequest
        : !monitor.autoApproveMcm
      : true;
    const shouldNotify = monitor.notifyUnsupportedLinks;
    const detail =
      autoKind && autoDisabled
        ? "Automatic approval is disabled; review this link manually."
        : "This platform has no supported automatic approval CLI; review this link manually.";
    const daXiangDelivery = shouldNotify
      ? yield* notifyOwner(saved, target, detail)
      : ("not_configured" as const);
    const outcome = manualApprovalOutcome({
      browserOpened,
      openError,
      shouldNotify,
      daXiangDelivery,
    });
    const record: DaxiangApprovalRecord = {
      id: `${messageKey}:${target.key}`,
      kind: target.kind,
      title: approvalTargetLabel(target),
      url: target.url,
      senderName: event.fromName ?? null,
      outcome,
      detail:
        outcome === "deliveryUnknown"
          ? `${detail} DaXiang delivery is unknown; not retrying automatically.`
          : openError
            ? `${detail} Browser: ${openError}`
            : detail,
      browserOpened,
      createdAt: yield* Clock.currentTimeMillis,
    };
    yield* Effect.uninterruptible(appendRecord(record));
    if (monitor.replyOnHandled && shouldReplyToSender(outcome)) {
      yield* replyToSender(event, `${detail}\n${target.url}`);
    }
    return outcome;
  });

  const handleTarget = Effect.fn("DaxiangApprovalService.handleTarget")(function* (
    saved: ServerSettings,
    target: ParsedApprovalTarget,
    event: DumboWatchMessage,
    messageKey: string,
  ) {
    const monitor = saved.daxiang.approvalMonitor;
    const shouldExecute =
      isDirectAutoApproveKind(target.kind) &&
      isProductionMcmTarget(target) &&
      (target.kind === "pr" ? monitor.autoApprovePullRequest : monitor.autoApproveMcm);
    if (!shouldExecute) {
      return yield* handleManualTarget(saved, target, event, messageKey);
    }
    if (handledTargets.has(autoApprovalDedupeKey(target.key))) return "skipped" as const;
    const result = yield* executor.execute(target, monitor);
    if (handledTargets.has(autoApprovalDedupeKey(result.key))) return "skipped" as const;
    if (result.outcome === "skipped" && result.detail?.includes("disabled")) {
      return yield* handleManualTarget(saved, target, event, messageKey);
    }
    const record: DaxiangApprovalRecord = {
      id: `${messageKey}:${result.key}`,
      kind: target.kind,
      title: approvalTargetLabel(target),
      url: target.url,
      senderName: event.fromName ?? null,
      outcome: result.outcome,
      detail: result.detail,
      browserOpened: false,
      createdAt: yield* Clock.currentTimeMillis,
    };
    yield* Effect.uninterruptible(appendRecord(record));
    if (shouldRememberApprovalOutcome(result.outcome, result.detail)) {
      boundedAdd(handledTargets, autoApprovalDedupeKey(result.key), 2000);
      if (result.outcome === "deliveryUnknown" && target.kind !== "pr") {
        boundedAdd(handledTargets, autoApprovalDedupeKey(target.key), 2000);
      }
    }
    if (monitor.replyOnHandled && shouldReplyToSender(result.outcome)) {
      const summary = result.detail ?? `Approval ${result.outcome}`;
      yield* replyToSender(event, `${approvalTargetLabel(target)}: ${summary}`);
    }
    return result.outcome;
  });

  const handleEvent = Effect.fn("DaxiangApprovalService.handleEvent")(function* (
    event: DumboWatchMessage,
    ownUid?: string,
  ) {
    if (event.event !== "message" || isSelfAuthoredApprovalEvent(event, ownUid)) return;
    const targets = extractApprovalTargets(event);
    if (targets.length === 0) return;
    const messageKey = approvalMessageKey(event, targets, ++anonymousMessageSequence);
    for (const target of targets) {
      const targetMessageKey = `${messageKey}:${target.key}`;
      if (handledMessages.has(targetMessageKey)) continue;
      const saved = yield* settings.getSettings.pipe(
        Effect.mapError(() => cliError("storage", "Could not read the Meituan settings.")),
      );
      if (!isMeituanServiceEnabled(saved, "daxiang") || !saved.daxiang.approvalMonitor.enabled)
        return;
      if (event.sessionType === "groupchat" && !saved.daxiang.approvalMonitor.includeGroupChats) {
        return;
      }
      const monitor = saved.daxiang.approvalMonitor;
      if (
        (target.kind === "mcm-plan" || target.kind === "mcm-event") &&
        isProductionMcmTarget(target) &&
        monitor.autoApproveMcm &&
        monitor.mcmApprovalDelaySeconds > 0
      ) {
        yield* FiberMap.run(
          delayedMcmApprovals,
          target.key,
          Effect.gen(function* () {
            const receivedAt = yield* Clock.currentTimeMillis;
            const createdAt = yield* executor
              .getMcmCreatedAt(target)
              .pipe(Effect.orElseSucceed(() => null));
            const now = yield* Clock.currentTimeMillis;
            const age = Math.max(0, now - (createdAt ?? receivedAt));
            const remaining = monitor.mcmApprovalDelaySeconds * 1000 - age;
            if (remaining > 0) yield* Effect.sleep(remaining);
            const current = yield* settings.getSettings;
            if (
              !isMeituanServiceEnabled(current, "daxiang") ||
              !current.daxiang.approvalMonitor.enabled ||
              !current.daxiang.approvalMonitor.autoApproveMcm ||
              (event.sessionType === "groupchat" &&
                !current.daxiang.approvalMonitor.includeGroupChats)
            ) {
              return;
            }
            const outcome = yield* handleTarget(current, target, event, messageKey);
            if (shouldHandleMessageOutcome(outcome)) {
              boundedAdd(handledMessages, targetMessageKey, 5000);
            }
          }).pipe(Effect.ignoreCause({ log: true })),
          { onlyIfMissing: true },
        );
      } else {
        const outcome = yield* handleTarget(saved, target, event, messageKey);
        if (shouldHandleMessageOutcome(outcome)) {
          boundedAdd(handledMessages, targetMessageKey, 5000);
        }
      }
    }
  });

  const watchOnce = Effect.fn("DaxiangApprovalService.watchOnce")(function* (
    invocation: CliInvocation,
    ownUid?: string,
  ) {
    const lastError = yield* Ref.make("");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner
          .spawn(
            ChildProcess.make(invocation.command, [...invocation.prefix, "watch"], {
              cwd: config.cwd,
              forceKillAfter: "1 second",
              ...(invocation.env ? { env: invocation.env, extendEnv: true } : {}),
            }),
          )
          .pipe(
            Effect.mapError(() => cliError("process_failed", "Could not start dumbo-web watch.")),
          );
        yield* publishCredentials({ loggedIn: true });
        yield* publishStatus("listening");
        const stdout = child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            line.trim()
              ? decodeWatchMessage(line).pipe(
                  Effect.flatMap((event) => handleEvent(event, ownUid)),
                  Effect.ignoreCause({ log: true }),
                )
              : Effect.void,
          ),
        );
        const stderr = child.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => Ref.set(lastError, line.slice(0, 500))),
        );
        yield* Effect.all([stdout, stderr, child.exitCode], { concurrency: "unbounded" });
      }),
    ).pipe(
      Effect.mapError((error) =>
        isDaxiangApprovalError(error)
          ? error
          : cliError("process_failed", "The DaXiang listener stopped unexpectedly."),
      ),
    );
    const detail = yield* Ref.get(lastError);
    return yield* cliError(
      /not logged in|login failed|missing cookies/iu.test(detail)
        ? "login_failed"
        : "process_failed",
      detail || "The DaXiang listener disconnected.",
    );
  });

  const startWatch = (invocation: CliInvocation, enhance: boolean, ownUid?: string) => {
    const attempt = Effect.fn("DaxiangApprovalService.watchAttempt")(function* (
      watchInvocation: CliInvocation,
    ) {
      yield* publishStatus("connecting");
      const outcome = yield* watchOnce(watchInvocation, ownUid).pipe(Effect.result);
      if (outcome._tag === "Failure") {
        const error = outcome.failure;
        yield* publishCredentials({ loggedIn: error.reason !== "login_failed" });
        yield* publishStatus(
          error.reason === "login_failed" ? "unauthenticated" : "error",
          error.message,
        );
      }
      yield* Effect.sleep("15 seconds");
    });
    return Effect.gen(function* () {
      const enhanced = enhance
        ? yield* prepareEnhancedDumboWeb(invocation.prefix[0]).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.tap((entry) =>
              runner
                .run({
                  command: invocation.command,
                  args: [entry, "--version"],
                  cwd: config.cwd,
                  timeout: "20 seconds",
                  maxOutputBytes: 16_384,
                  outputMode: "truncate",
                  ...(invocation.env ? { env: invocation.env } : {}),
                })
                .pipe(
                  Effect.flatMap((result) =>
                    result.code === 0 && !result.timedOut
                      ? Effect.void
                      : Effect.fail("The enhanced dumbo-web CLI did not start."),
                  ),
                ),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Could not apply dumbo-web card enhancement", error).pipe(
                Effect.as(undefined),
              ),
            ),
          )
        : undefined;
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        enhancementFailed: enhance && enhanced === undefined,
      }));
      // Periodically invoke a lightweight api.neixin.cn HTTP call while watching over WebSocket
      // so dumbo-web captures rotated dx-sso headers and refreshes dx-sign / xsid before expiry.
      yield* Effect.forever(
        Effect.sleep("6 hours").pipe(
          Effect.andThen(runDumbo(["whoami"], "20 seconds")),
          Effect.ignoreCause({ log: true }),
        ),
      ).pipe(Effect.forkScoped);
      yield* attempt(enhanced ? { ...invocation, prefix: [enhanced] } : invocation).pipe(
        Effect.forever,
        Effect.asVoid,
      );
    }).pipe(Effect.scoped, Effect.forkScoped);
  };

  const closeBrowserLogin = Effect.fn("DaxiangApprovalService.closeBrowserLogin")(function* () {
    const session = loginSession;
    if (!session) return;
    loginSession = undefined;
    yield* Scope.close(session.scope, Exit.void);
    yield* Deferred.succeed(session.done, undefined);
  }, Effect.uninterruptible);

  const scheduleDisabledBrowserLoginClose = Effect.gen(function* () {
    if (!loginSession) return;
    const saved = yield* settings.getSettings;
    if (!isMeituanServiceEnabled(saved, "daxiang")) yield* closeBrowserLogin();
  }).pipe(
    loginLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(scope),
    Effect.asVoid,
  );

  const reconcile = Effect.fn("DaxiangApprovalService.reconcile")(
    function* (closeLoginOnDisable: Effect.Effect<void>) {
      if (watchFiber) {
        yield* Fiber.interrupt(watchFiber);
        watchFiber = undefined;
      }
      yield* SubscriptionRef.update(state, (current) => ({ ...current, enhancementFailed: false }));
      const saved = yield* settings.getSettings.pipe(
        Effect.mapError(() => cliError("storage", "Could not read the Meituan settings.")),
      );
      const enabled = isMeituanServiceEnabled(saved, "daxiang");
      if (!enabled || !saved.daxiang.approvalMonitor.enabled) {
        yield* publishCredentials({ loggedIn: false });
        yield* publishStatus("disabled");
        if (!enabled) yield* closeLoginOnDisable;
        return;
      }
      const invocation = yield* resolveInvocation();
      const statusOutput = yield* runDumbo(["status"]);
      const status = yield* decodeStatus(statusOutput).pipe(
        Effect.mapError(() => cliError("process_failed", "Could not read dumbo-web login status.")),
      );
      const loggedIn = status.loggedIn ?? status.uid !== undefined;
      yield* publishCredentials({ ...status, loggedIn });
      if (!loggedIn) {
        return yield* publishStatus("unauthenticated");
      }
      watchFiber = yield* startWatch(
        invocation,
        saved.daxiang.approvalMonitor.enhanceDumboWeb,
        status.uid,
      );
    },
    reconcileLock.withPermits(1),
    (effect) =>
      effect.pipe(
        Effect.catch((error: DaxiangApprovalError) =>
          publishCredentials({ loggedIn: false }).pipe(
            Effect.andThen(
              publishStatus(
                error.reason === "missing_cli"
                  ? "missing_cli"
                  : error.reason === "login_failed"
                    ? "unauthenticated"
                    : "error",
                error.message,
              ),
            ),
          ),
        ),
      ),
  );

  const mutate = Effect.fn("DaxiangApprovalService.mutate")(
    function* (input: DaxiangApprovalMutation, sessionId: string) {
      if (input.type === "clear_records") {
        return yield* SubscriptionRef.update(state, (current) => ({ ...current, records: [] }));
      }
      if (input.type === "cancel_browser_login") {
        if (input.threadId === loginSession?.threadId && sessionId === loginSession.sessionId) {
          yield* closeBrowserLogin();
        }
        return;
      }
      if (input.type === "refresh" || input.type === "restart")
        return yield* reconcile(closeBrowserLogin());

      const saved = yield* settings.getSettings.pipe(
        Effect.mapError(() => cliError("storage", "Could not read the Meituan settings.")),
      );
      if (!isMeituanServiceEnabled(saved, "daxiang")) {
        return yield* cliError("disabled", "DaXiang is disabled on this environment.");
      }
      if (input.type === "open_browser_login") {
        if (loginSession && loginSession.sessionId !== sessionId) {
          return yield* cliError("login_failed", "A DaXiang sign-in is already in progress.");
        }
        if (!loginSession) {
          yield* resolveInvocation();
          const child = yield* Scope.fork(scope);
          const done = yield* Deferred.make<void>();
          const tab = yield* browser.openPrivateTab("https://x.sankuai.com/", sessionId).pipe(
            Scope.provide(child),
            Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
            Effect.tapError((error) =>
              Effect.logWarning("Could not start the DaXiang login browser", {
                cause: error.cause,
              }),
            ),
            Effect.mapError(() =>
              cliError("login_failed", "Could not open the DaXiang login browser."),
            ),
          );
          loginSession = { ...tab, sessionId, scope: child, done };
          yield* Deferred.await(done).pipe(
            Effect.timeoutOrElse({
              duration: "10 minutes",
              orElse: () =>
                loginLock.withPermits(1)(
                  Effect.suspend(() =>
                    loginSession?.threadId === tab.threadId ? closeBrowserLogin() : Effect.void,
                  ),
                ),
            }),
            Effect.forkIn(scope),
          );
        }
        return { threadId: loginSession.threadId, tabId: loginSession.tabId };
      }
      if (input.type === "finish_browser_login") {
        if (input.threadId !== loginSession?.threadId || sessionId !== loginSession.sessionId) {
          return yield* cliError("login_failed", "The DaXiang login session has expired.");
        }
        yield* runDumbo(["login", "--port", String(loginSession.port)], "45 seconds").pipe(
          Effect.mapError(() =>
            cliError("login_failed", "Could not import DaXiang login from the built-in browser."),
          ),
        );
        yield* closeBrowserLogin();
      }
      if (input.type === "login") {
        const port = input.port ?? saved.daxiang.approvalMonitor.chromeCdpPort;
        yield* runDumbo(["login", "--port", String(port)], "45 seconds").pipe(
          Effect.mapError((error) =>
            error.reason === "missing_cli" ? error : cliError("login_failed", error.message),
          ),
        );
      }
      yield* reconcile(closeBrowserLogin());
    },
    Effect.map((result) => result ?? undefined),
    loginLock.withPermits(1),
    (effect) => effect.pipe(Effect.provideService(Scope.Scope, scope)),
  );

  const start = Effect.fn("DaxiangApprovalService.start")(
    function* () {
      const changes = settings.subscribeChanges.pipe(
        Effect.map((updates) =>
          Stream.fromEffect(settings.getSettings.pipe(Effect.orElseSucceed(() => null))).pipe(
            Stream.concat(updates),
            Stream.tap((saved) =>
              saved &&
              (!isMeituanServiceEnabled(saved, "daxiang") ||
                !saved.daxiang.approvalMonitor.enabled ||
                !saved.daxiang.approvalMonitor.autoApproveMcm)
                ? FiberMap.clear(delayedMcmApprovals)
                : Effect.void,
            ),
            Stream.map((saved) => (saved ? approvalWatchSettingsKey(saved) : "initial-reconcile")),
          ),
        ),
      );
      yield* Stream.unwrap(changes).pipe(
        Stream.changes,
        Stream.runForEach(() =>
          reconcile(scheduleDisabledBrowserLoginClose).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.forkScoped,
      );
    },
    (effect) => effect.pipe(Effect.provideService(Scope.Scope, scope)),
  );

  return DaxiangApprovalService.of({
    subscribe: (includeKms) =>
      SubscriptionRef.changes(state).pipe(
        Stream.map((snapshot) =>
          includeKms
            ? snapshot
            : { ...snapshot, records: snapshot.records.filter((record) => record.kind !== "kms") },
        ),
      ),
    mutate,
    start: start(),
  });
});

export const layer = Layer.effect(DaxiangApprovalService, make);
