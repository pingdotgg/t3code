import {
  AgentSessionScanResult,
  AuthMcpApprovalDetails,
  GuestStreamEvent,
  type AuthMcpApprovalDecision,
  type ProviderAuthState,
  type ProviderInstallState,
  type ProviderInstanceId,
  type ServerProvider,
  type ProjectId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  type McpApprovalAnswer,
  type WelcomeEnvironment,
  type GuestFrame,
  PairingTokenRejectedError,
  GuestRequestRefusedError,
  GuestHistoryDecodeError,
  OnboardingApi,
} from "./OnboardingApi.ts";

export interface OnboardingMemoryState {
  readonly bootstrapMethods: ReadonlyArray<string>;
  readonly pairingToken: string;
  readonly approval: McpApprovalAnswer<AuthMcpApprovalDetails>;
  readonly welcome: WelcomeEnvironment;
  readonly scan: AgentSessionScanResult;
  readonly guest: {
    readonly credential: string;
    readonly events: ReadonlyArray<GuestStreamEvent>;
  } | null;
  /** Whether Welcome was already finished; not by default. */
  readonly completed?: boolean;
}

export const defaultOnboardingMemoryState: OnboardingMemoryState = {
  bootstrapMethods: ["one-time-token"],
  pairingToken: "test-token-123",
  approval: {
    kind: "ok",
    value: {
      clientName: "Claude Code",
      redirectHost: "127.0.0.1:43123",
      environmentHost: "localhost:3773",
      csrfToken: "csrf-memory",
      oneClickAccess: [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ],
    },
  },
  welcome: {
    label: "This Mac",
    os: "darwin",
    providers: [],
    binaryPaths: {},
    cwd: "/Users/memory",
    codexModes: {},
    setupModeLocked: [],
    canManageProviders: true,
    canOperateTerminal: true,
  },
  guest: null,
  scan: Schema.decodeSync(AgentSessionScanResult)({
    candidates: [
      {
        path: "/Users/memory/code/t3code",
        title: "t3code",
        sources: ["claudeAgent"],
        threadCount: 12,
        lastActiveAt: "2026-11-25T10:00:00.000Z",
        alreadyImported: false,
      },
    ],
    scannedAt: "2026-11-26T00:00:00.000Z",
  }),
};

export const makeMemory = (initial: OnboardingMemoryState = defaultOnboardingMemoryState) =>
  Layer.effect(
    OnboardingApi,
    Effect.gen(function* () {
      const completedRef = yield* Ref.make(initial.completed ?? false);
      // Installs finish at once and sign-ins wait for a code; both change the computer's agents.
      const welcomeRef = yield* SubscriptionRef.make(initial.welcome);
      const installs = yield* SubscriptionRef.make<Record<string, ProviderInstallState>>({});
      const auths = yield* SubscriptionRef.make<Record<string, ProviderAuthState>>({});
      const changeProvider = (
        instanceId: ProviderInstanceId,
        change: (provider: ServerProvider) => ServerProvider,
      ) =>
        SubscriptionRef.update(welcomeRef, (welcome) => ({
          ...welcome,
          providers: welcome.providers.map((provider) =>
            provider.instanceId === instanceId ? change(provider) : provider,
          ),
        }));
      const authState = (
        instanceId: ProviderInstanceId,
        phase: ProviderAuthState["phase"],
        interaction: ProviderAuthState["interaction"] = null,
      ): ProviderAuthState => ({
        instanceId,
        phase,
        flowId: phase === "idle" ? null : "flow-1",
        authorizationUrl: null,
        expiresAt: null,
        message: null,
        methods: [],
        interaction,
      });
      const setAuth = (state: ProviderAuthState) =>
        SubscriptionRef.update(auths, (all) => ({ ...all, [state.instanceId]: state }));
      const pairedRef = yield* Ref.make(false);
      const guestPaired = yield* Ref.make(false);
      return {
        guestSession: Effect.fn("OnboardingApiMemory.guestSession")(function* () {
          return yield* Ref.get(guestPaired);
        }),
        guestRedeem: Effect.fn("OnboardingApiMemory.guestRedeem")(function* (input: {
          readonly credential: string;
          readonly name: string;
        }) {
          if (initial.guest === null || input.credential !== initial.guest.credential) {
            return yield* new GuestRequestRefusedError({
              operation: "redeem",
              status: 403,
              reason: msg("This link has ended or is not valid"),
            });
          }
          yield* Ref.set(guestPaired, true);
        }),
        guestStream: () =>
          initial.guest === null
            ? Stream.succeed<GuestFrame>({ _tag: "rejected" })
            : Stream.fromIterable(
                initial.guest.events.map((event): GuestFrame => ({ _tag: "event", event })),
              ),
        guestHistory: Effect.fn("OnboardingApiMemory.guestHistory")(function* () {
          return yield* new GuestHistoryDecodeError({});
        }),
        guestSend: Effect.fn("OnboardingApiMemory.guestSend")(function* () {
          yield* Effect.void;
        }),
        authInfo: Effect.map(Ref.get(pairedRef), (authenticated) => ({
          authenticated,
          bootstrapMethods: initial.bootstrapMethods,
        })),
        pair: Effect.fn("OnboardingApiMemory.pair")(function* (credential: string) {
          if (credential.trim() !== initial.pairingToken) {
            return yield* new PairingTokenRejectedError({});
          }
          yield* Ref.set(pairedRef, true);
        }),
        mcpApproval: Effect.fn("OnboardingApiMemory.mcpApproval")(function* (
          _query: Readonly<Record<string, string>>,
        ) {
          return yield* Effect.succeed(initial.approval);
        }),
        mcpDecision: Effect.fn("OnboardingApiMemory.mcpDecision")(function* (
          _query: Readonly<Record<string, string>>,
          decision: AuthMcpApprovalDecision,
        ) {
          return yield* Effect.succeed(
            decision._tag === "deny"
              ? ({
                  kind: "redirect",
                  url: "http://127.0.0.1:43123/callback?error=access_denied",
                } as const)
              : ({ kind: "redirect", url: "http://127.0.0.1:43123/callback?code=memory" } as const),
          );
        }),
        welcome: SubscriptionRef.get(welcomeRef),
        welcomeUpdates: Stream.concat(
          Stream.fromEffect(SubscriptionRef.get(welcomeRef)),
          SubscriptionRef.changes(welcomeRef),
        ),
        refreshProviders: Effect.void,
        scanProjects: Effect.succeed(initial.scan),
        allowUsageAccess: Effect.void,
        runSetupCommand: Effect.fn("OnboardingApiMemory.runSetupCommand")(function* () {
          yield* Effect.void;
        }),
        turnOnProvider: Effect.fn("OnboardingApiMemory.turnOnProvider")(function* () {
          yield* Effect.void;
        }),
        setUpProvider: Effect.fn("OnboardingApiMemory.setUpProvider")(function* (instanceId) {
          yield* changeProvider(instanceId, (provider) => ({
            ...provider,
            enabled: true,
            status: "warning",
          }));
        }),
        installUpdates: (instanceId) =>
          Stream.concat(
            Stream.fromEffect(SubscriptionRef.get(installs)),
            SubscriptionRef.changes(installs),
          ).pipe(
            Stream.map((all) => all[instanceId]),
            Stream.filter((state): state is ProviderInstallState => state !== undefined),
          ),
        startInstall: Effect.fn("OnboardingApiMemory.startInstall")(function* (instanceId) {
          const welcome = yield* SubscriptionRef.get(welcomeRef);
          const provider = welcome.providers.find((entry) => entry.instanceId === instanceId);
          if (provider === undefined) return yield* Effect.die("unknown agent");
          const state = (phase: ProviderInstallState["phase"]): ProviderInstallState => ({
            driver: provider.driver,
            operationId: "install-1",
            phase,
            downloadedBytes: 0,
            totalBytes: null,
            version: null,
            installedVersion: null,
            canRemove: false,
            message: null,
          });
          yield* SubscriptionRef.update(installs, (all) => ({
            ...all,
            [instanceId]: state("succeeded"),
          }));
          yield* changeProvider(instanceId, (entry) => ({
            ...entry,
            installed: true,
            version: "1.0.0",
            status: "error",
            auth: { status: "unauthenticated" },
          }));
          return state("downloading");
        }),
        cancelInstall: Effect.fn("OnboardingApiMemory.cancelInstall")(function* () {
          yield* Effect.void;
        }),
        authUpdates: (instanceId) =>
          Stream.concat(
            Stream.fromEffect(SubscriptionRef.get(auths)),
            SubscriptionRef.changes(auths),
          ).pipe(Stream.map((all) => all[instanceId] ?? authState(instanceId, "idle"))),
        startAuth: Effect.fn("OnboardingApiMemory.startAuth")(function* ({ instanceId }) {
          const state = authState(instanceId, "waiting", {
            type: "browser",
            id: "interaction-1",
            url: "https://claude.ai/oauth/authorize?memory=1",
            requiresConsent: false,
            acceptsCallback: true,
          });
          yield* setAuth(state);
          return state;
        }),
        cancelAuth: Effect.fn("OnboardingApiMemory.cancelAuth")(function* ({ instanceId }) {
          yield* setAuth(authState(instanceId, "cancelled"));
        }),
        respondAuth: Effect.fn("OnboardingApiMemory.respondAuth")(function* () {
          yield* Effect.void;
        }),
        completeAuth: Effect.fn("OnboardingApiMemory.completeAuth")(function* ({ instanceId }) {
          yield* setAuth(authState(instanceId, "succeeded"));
          yield* changeProvider(instanceId, (entry) => ({
            ...entry,
            status: "ready",
            auth: { status: "authenticated" },
          }));
        }),
        openSignInPage: Effect.fn("OnboardingApiMemory.openSignInPage")(function* () {
          return yield* Effect.succeed(true);
        }),
        importThreads: Effect.fn("OnboardingApiMemory.importThreads")(function* () {
          return yield* Effect.succeed({ importedCount: 12, skippedCount: 0 });
        }),
        createProject: Effect.fn("OnboardingApiMemory.createProject")(function* () {
          yield* Effect.void;
        }),
        projectAt: Effect.fn("OnboardingApiMemory.projectAt")(function* () {
          return yield* Effect.succeed(Option.none<ProjectId>());
        }),
        awaitProject: Effect.fn("OnboardingApiMemory.awaitProject")(function* () {
          return yield* Effect.succeed(true);
        }),
        onboardingCompleted: Ref.get(completedRef),
        completeOnboarding: Ref.set(completedRef, true),
      };
    }),
  );

export const layerMemory = makeMemory();
