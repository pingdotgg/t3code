import * as Schema from "effect/Schema";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";
import type { CommandId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import {
  AutoRouteExclusion,
  hasVendorExclusions,
  type AutoRoutingConstraints,
  type ModelSelection,
  type QuotaProfileBinding,
} from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  LinkedWorkflowSeat,
  ProviderWorkflowParticipation,
} from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { recordQuotaShadow } from "./AutoQuotaShadow.ts";
import type { WorkflowAssignmentRetry } from "./AutoWorkflowDemand.ts";
import {
  chooseQuotaDestination,
  excludesQuotaVendor,
  quotaWorkflowSeats,
} from "./chooseQuotaDestination.ts";

const encodeLinkedAllowance = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.Boolean,
      Schema.NullOr(Schema.String),
    ]),
  ),
);
export function linkedQuotaProof(
  projectId: ProjectId,
  threadId: ThreadId,
  receipt: Pick<AutoRouteDecision, "entitlement" | "onCredits" | "accountBinding">,
) {
  return usageAccountKey(
    encodeLinkedAllowance([
      projectId,
      threadId,
      receipt.entitlement,
      receipt.onCredits === true,
      receipt.accountBinding ?? null,
    ]),
  )!;
}
/** The seat an accepted linked profile pins its route to, at launch and at its first message. */
export const acceptedLinkedSeat = (
  binding: QuotaProfileBinding,
  selection: ModelSelection,
): LinkedWorkflowSeat => ({
  participant: {
    id: "accepted",
    targets: [
      {
        driverKind: binding.driver,
        providerInstanceId: selection.instanceId,
        model: selection.model,
        options: selection.options,
      },
    ],
  },
  assignments: [],
  excludedDrivers: [],
});
export class QuotaRouteUnavailable extends Schema.TaggedError<QuotaRouteUnavailable>()(
  "QuotaRouteUnavailable",
  { message: Schema.String, exclusions: Schema.optionalKey(Schema.Array(AutoRouteExclusion)) },
) {}

type QuotaRouteError =
  | QuotaRouteUnavailable
  | ServerSettingsError
  | ProjectionStoreV2Error
  | ProjectService.ProjectOperationError
  | SqlError
  | Schema.SchemaError;

export interface QuotaDestinationRequest {
  readonly retryOfRunId?: RunId;
  readonly retryWorkflowAssignment?: WorkflowAssignmentRetry;
  readonly linkedSeat?: LinkedWorkflowSeat;
  readonly requestId: CommandId;
  readonly requestedAtMs?: number;
  readonly projectId: ProjectId;
  readonly requesterThreadId?: ThreadId;
  readonly cwd?: string;
  readonly workClass: AutoRouteDecision["workClass"];
  readonly background?: boolean;
  readonly requiredOptions?: ModelSelection["options"];
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
  readonly role?: DelegatedTaskRole;
  readonly runtimeMode?: RuntimeMode;
  readonly reviewOfInstanceId?: ServerProvider["instanceId"];
  readonly workflow?: ProviderWorkflowParticipation;
  readonly declarationTaskId?: NodeId;
  readonly accepts: (provider: ServerProvider, selection: ModelSelection) => boolean;
}

export function describeAutoRouteExclusions(exclusions: readonly AutoRouteExclusion[] | undefined) {
  if (!exclusions?.length) return "";
  const issues = new Set(exclusions.map((entry) => entry.fundingIssue));
  const guidance = [];
  if (issues.has("missing_chatgpt_workspace"))
    guidance.push(
      "A shared ChatGPT login didn't identify its workspace. In Settings → Providers & models, add a Codex account with Codex's own login.",
    );
  if (issues.has("claude_setup_token"))
    guidance.push(
      "A Claude setup token needs a recent turn whose overage status confirms paid extra usage is off before Auto can use it, or a regular Claude sign-in with extra usage disabled.",
    );
  const accounts = exclusions.map(({ instanceId, model, reason, fundingSource }) =>
    [instanceId, model, reason, fundingSource].filter((value) => value !== null).join(" "),
  );
  return " " + [...guidance, `Excluded accounts (${accounts.join(", ")}).`].join(" ");
}

type UnavailableQuota = {
  readonly exclusions?: readonly AutoRouteExclusion[];
} & (
  | { readonly kind: "unknown" }
  | {
      readonly kind: "usage_limited";
      readonly driver: ServerProvider["driver"];
      readonly accounts: ReadonlyArray<ServerProvider["instanceId"]>;
    }
  | {
      readonly kind: "measured" | "estimated";
      readonly atMs: number;
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
      readonly accounts?: ReadonlyArray<ServerProvider["instanceId"]>;
    }
);

type QuotaAvailability =
  | UnavailableQuota
  | {
      readonly kind: "ready";
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
      readonly entitlement: string | null;
      readonly onCredits: boolean;
      readonly accountBinding?: string | null;
    };

export class AutoQuotaRouting extends Context.Service<
  AutoQuotaRouting,
  {
    /** `cachedOnly` judges from current observations without probing providers. */
    readonly availability: (
      request: Omit<QuotaDestinationRequest, "requestId"> & { readonly cachedOnly?: boolean },
    ) => Effect.Effect<QuotaAvailability, QuotaRouteError>;
    readonly select: (
      request: QuotaDestinationRequest,
    ) => Effect.Effect<AutoRouteDecision, QuotaRouteError>;
    readonly withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/orchestration-v2/AutoQuotaRouting") {}

export const layer = Layer.effect(
  AutoQuotaRouting,
  Effect.gen(function* () {
    const accounts = yield* AccountRouting.AccountRouting;
    const projects = yield* ProjectService.ProjectService;
    const instances = yield* ProviderInstanceRegistry;
    const ledger = yield* SqlClient.SqlClient;
    const gate = yield* Semaphore.make(1);
    const candidates = Effect.fn("AutoQuotaRouting.candidates")(
      function* (input: Omit<QuotaDestinationRequest, "requestId">, cachedOnly: boolean) {
        const cwd =
          input.cwd ?? Option.getOrNull(yield* projects.getById(input.projectId))?.workspaceRoot;
        if (!cwd)
          return yield* new QuotaRouteUnavailable({
            message: "Auto could not identify the destination workspace.",
          });
        const registered = new Set(
          (yield* instances.listInstances)
            .filter((account) => account.enabled)
            .map((account) => account.instanceId),
        );
        const seats = yield* quotaWorkflowSeats(input.projectId, input);
        const background = input.background ?? input.workClass !== "interactive";
        const restricted =
          input.workClass === "scheduled" && hasVendorExclusions(input.routingConstraints);
        const context = yield* accounts.quotaCandidateContext({
          projectId: input.projectId,
          ...(input.requesterThreadId === undefined
            ? {}
            : { requesterThreadId: input.requesterThreadId }),
          cwd,
          registered,
          refreshUnavailable: restricted,
          acceptsSelection: restricted
            ? (provider, selection) =>
                !excludesQuotaVendor(input.routingConstraints, provider.driver, selection.model) &&
                input.accepts(provider, selection)
            : input.accepts,
          ...(input.requiredOptions?.length ? { requiredOptions: input.requiredOptions } : {}),
          includeTierAlternatives:
            input.routingConstraints?.capabilityTier !== undefined ||
            input.routingConstraints?.minTier !== undefined,
          seats: input.linkedSeat ? [...seats, input.linkedSeat.participant] : seats,
          ...(input.retryOfRunId === undefined ? {} : { retrying: true }),
          cachedOnly,
          ...(background ? { background: true } : {}),
        });
        const chosen = yield* chooseQuotaDestination(context, input.workClass, input);
        if (chosen.exclusions.length || (chosen.kind === "selected" && chosen.comparisonFailure)) {
          yield* Effect.annotateCurrentSpan({
            ...(chosen.kind === "selected" && chosen.comparisonFailure
              ? { "auto.comparison_failure": chosen.comparisonFailure }
              : {}),
            "auto.exclusions": chosen.exclusions.map(
              ({ instanceId, model, reason, fundingSource }) =>
                [instanceId, model ?? "", reason, fundingSource].join(" "),
            ),
          });
        }
        return { chosen, context };
      },
      Effect.provideService(SqlClient.SqlClient, ledger),
    );
    const decide = Effect.fn("AutoQuotaRouting.decide")(
      function* (input: QuotaDestinationRequest) {
        const requestedAtMs = input.requestedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        const { context, chosen } = yield* candidates(input, false);
        const proposed = chosen.kind === "selected" ? chosen.decision : null;
        yield* recordQuotaShadow({
          ...(input.retryOfRunId === undefined ? {} : { retryOfRunId: input.retryOfRunId }),
          fundingEvidence:
            chosen.kind === "selected"
              ? chosen.fundingEvidence
              : chosen.exclusions.some((entry) => entry.reason === "funding_unverified")
                ? "unknown"
                : (context.catalogEvidence ?? "unknown"),
          ...(chosen.exclusions.length ? { exclusions: chosen.exclusions } : {}),
          requestId: input.requestId,
          projectId: input.projectId,
          workClass: input.workClass,
          proposed,
          rotation: chosen.kind === "selected" ? chosen.rotation : null,
          ...(input.workflow?.rounds ? { requestedRounds: input.workflow.rounds.length } : {}),
          atMs: context.nowMs,
          requestedAtMs,
        }).pipe(Effect.ignoreCause({ log: true }));
        return chosen;
      },
      Effect.provideService(SqlClient.SqlClient, ledger),
    );
    return {
      withAdmission: gate.withPermit,
      availability: Effect.fn("AutoQuotaRouting.availability")(function* (input) {
        const { context, chosen } = yield* candidates(input, input.cachedOnly === true);
        if (chosen.kind === "selected")
          return {
            kind: "ready" as const,
            selection: chosen.decision.selection,
            driver: chosen.decision.driver,
            entitlement: chosen.decision.entitlement,
            ...(chosen.decision.accountBinding === undefined
              ? {}
              : { accountBinding: chosen.decision.accountBinding }),
            onCredits: chosen.decision.onCredits === true,
          };
        const { recovery, exclusions, limited } = chosen;
        const unavailable = limited
          ? {
              kind: "usage_limited" as const,
              driver: limited.driver,
              accounts: limited.accounts,
              exclusions,
            }
          : { kind: "unknown" as const, exclusions };
        if (recovery.kind !== "measured" && recovery.kind !== "estimated") return unavailable;
        const selection = recovery.selection;
        const driver = context.providers.find(
          (provider) => provider.instanceId === selection?.instanceId,
        )?.driver;
        return selection && driver
          ? {
              kind: recovery.kind,
              atMs: recovery.atMs,
              exclusions,
              selection,
              driver,
              ...(limited === undefined ? {} : { accounts: limited.accounts }),
            }
          : unavailable;
      }),
      select: Effect.fn("AutoQuotaRouting.select")(function* (input) {
        const chosen = yield* decide(input);
        if (chosen.kind === "selected")
          return {
            ...chosen.decision,
            ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
            ...(input.requiredOptions?.length ? { requiredOptions: input.requiredOptions } : {}),
            ...(input.reviewOfInstanceId === undefined
              ? {}
              : { reviewOfInstanceId: input.reviewOfInstanceId }),
            ...(input.routingConstraints === undefined
              ? {}
              : { routingConstraints: input.routingConstraints }),
          };
        const { recovery, workflowRefusal } = chosen;
        // A refused participant has no route on any account, so funding and exclusions would mislead.
        if (workflowRefusal && workflowRefusal.reason !== "no_route")
          return yield* new QuotaRouteUnavailable({ message: workflowRefusal.message });
        const message =
          recovery.kind === "measured" || recovery.kind === "estimated"
            ? `Auto has no eligible route now. The earliest ${recovery.kind} recovery is ${DateTime.formatIso(DateTime.makeUnsafe(recovery.atMs))}.`
            : chosen.limited !== undefined
              ? "Auto has no eligible route now. Every eligible provider is currently usage-limited and the next available time is unknown."
              : "Auto has no eligible provider with verified funding for this workspace. The next available time is unknown.";
        return yield* new QuotaRouteUnavailable({
          message:
            message +
            (workflowRefusal ? ` ${workflowRefusal.message}` : "") +
            describeAutoRouteExclusions(chosen.exclusions),
          exclusions: chosen.exclusions,
        });
      }),
    };
  }),
);
