import {
  AgentSessionScanResult,
  AuthMcpApprovalDetails,
  GuestStreamEvent,
  type AuthMcpApprovalDecision,
  type ProjectId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
        welcome: Effect.succeed(initial.welcome),
        refreshProviders: Effect.void,
        scanProjects: Effect.succeed(initial.scan),
        allowUsageAccess: Effect.void,
        runSetupCommand: Effect.fn("OnboardingApiMemory.runSetupCommand")(function* () {
          yield* Effect.void;
        }),
        turnOnProvider: Effect.fn("OnboardingApiMemory.turnOnProvider")(function* () {
          yield* Effect.void;
        }),
        setCodexMode: Effect.fn("OnboardingApiMemory.setCodexMode")(function* () {
          yield* Effect.void;
        }),
        startSignIn: Effect.fn("OnboardingApiMemory.startSignIn")(function* () {
          return yield* Effect.succeed({
            phase: "waiting",
            url: "https://auth.openai.com/authorize?memory=1",
            message: null,
          });
        }),
        signInUpdates: () => Stream.empty,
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
