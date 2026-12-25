import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ConnectorError, ConnectorId } from "@t3tools/contracts/connectors";
import {
  type BoundaryPolicyMode,
  type DecisionItem,
  DecisionQueueError,
} from "@t3tools/contracts/decisionQueue";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { resolveCompanyShell } from "../../companyBrain/resolveCompanyProject.ts";
import type { UpstreamCallResult } from "../../connectors/connectorClient.ts";
import * as Connectors from "../../connectors/Connectors.ts";
import { googleMissingArguments } from "../../connectors/google/googleTools.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { computePayloadHash } from "../policy/canonicalJson.ts";
import * as PolicyKernelService from "../policy/PolicyKernelService.ts";
import * as ThreadNotices from "../ThreadNotices.ts";
import {
  type ConnectorAction,
  type ConnectorReach,
  describeConnectorAction,
} from "./connectorAction.ts";

/** The call T4 makes once the owner approves, kept with the request. */
const HeldCall = Schema.fromJsonString(
  Schema.Struct({
    connectorId: ConnectorId,
    tool: Schema.String,
    arguments: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
type HeldCall = typeof HeldCall.Type;
const encodeHeldCall = Schema.encodeEffect(HeldCall);
const decodeHeldCall = Schema.decodeUnknownOption(HeldCall);

const heldCall = (decision: DecisionItem) =>
  decision.kind === "connector-mutation" && decision.targetKind === "connector"
    ? Option.getOrUndefined(decodeHeldCall(decision.privateContent))
    : undefined;

/** A request as its owner reads it: in words. The call behind them stays on the server. */
export const shownToOwner = (decision: DecisionItem): DecisionItem => {
  if (heldCall(decision) === undefined) return decision;
  const { privateContent: _call, ...shown } = decision;
  return shown;
};

export interface ConnectorCall extends HeldCall {
  /** Where the agent works. Null outside any project, where only the rule for everywhere counts. */
  readonly projectId: ProjectId | null;
}

export type ConnectorReview =
  | { readonly _tag: "allowed" }
  | { readonly _tag: "denied"; readonly message: string }
  | {
      readonly _tag: "ask";
      readonly connector: string;
      readonly action: ConnectorAction;
      /** Names exactly this call, so an answer to another one never counts for it. */
      readonly hash: string;
      /** The company or project the agent works for. */
      readonly work: ProjectId | null;
    };

type GuardError = ConnectorError | PolicyKernelService.PolicyKernelError;

/**
 * Decides whether an agent may use a connector. Reading goes through, and so do changes only the
 * owner sees. What reaches other people waits for the owner, whatever mode the agent runs in,
 * unless they turned that off for the connector.
 */
export class ConnectorGuard extends Context.Service<
  ConnectorGuard,
  {
    readonly review: (call: ConnectorCall) => Effect.Effect<ConnectorReview, GuardError>;
    /** Keeps a call the agent's own client cannot ask about, for the owner to answer in the chat. */
    readonly hold: (input: {
      readonly call: ConnectorCall;
      readonly review: Extract<ConnectorReview, { readonly _tag: "ask" }>;
      readonly threadId: ThreadId;
      readonly agent: string;
    }) => Effect.Effect<DecisionItem, GuardError>;
    /**
     * Makes the call the owner just approved and says in the chat that asked what became of it.
     * Fails when it was not done. Leaves requests that hold no connector call alone.
     */
    readonly settle: (decision: DecisionItem) => Effect.Effect<DecisionItem, DecisionQueueError>;
  }
>()("t3/t4/connectors/ConnectorGuard") {}

const STRICTEST_FIRST: ReadonlyArray<BoundaryPolicyMode> = [
  "off",
  "read-only",
  "owner-review",
  "ask-before-changes",
  "full-access",
];

/** For a change whose answer never came: the service may have made it before the line went dead. */
export const MAY_HAVE_WORKED = "It may have gone through, so check before trying again.";

class UnknownOutcome extends Schema.TaggedError<UnknownOutcome>()("UnknownOutcome", {
  message: Schema.String,
}) {}

const requiredArguments = (inputSchema: unknown): ReadonlyArray<string> =>
  Predicate.hasProperty(inputSchema, "required") && Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((key) => typeof key === "string")
    : [];

const failureText = ({ content }: UpstreamCallResult) =>
  content
    .flatMap((part) =>
      Predicate.hasProperty(part, "text") && typeof part.text === "string" ? [part.text] : [],
    )
    .join(" ")
    .slice(0, 500) || "The service refused it.";

const make = Effect.gen(function* () {
  const connectors = yield* Connectors.Connectors;
  const policy = yield* PolicyKernelService.PolicyKernelService;
  const projects = yield* ProjectService.ProjectService;
  const notices = yield* ThreadNotices.ThreadNotices;
  const digest = yield* Digest.Digest;

  const hashOf = ({ connectorId, tool, arguments: args }: HeldCall) =>
    computePayloadHash({ connectorId, tool, arguments: args }).pipe(
      Effect.provideService(Digest.Digest, digest),
    );

  const describe = Effect.fn("ConnectorGuard.describe")(function* (call: HeldCall) {
    // Fails in the words a call would when the connector or its tool is not there.
    const tool = yield* connectors.describeTool(call.connectorId, call.tool);
    const connector = (yield* connectors.list).find(({ id }) => id === call.connectorId);
    if (connector === undefined) {
      return yield* new ConnectorError({
        reason: "unknown_connector",
        message: `No connector is named ${call.connectorId}.`,
      });
    }
    // Nobody should be asked about a call that cannot work, such as an email to no one.
    const missing =
      connector.source._tag === "google"
        ? googleMissingArguments(call.tool, call.arguments)
        : requiredArguments(tool.inputSchema).filter((key) => call.arguments[key] === undefined);
    if (missing.length > 0) {
      return yield* new ConnectorError({
        reason: "provider_error",
        message: `${call.tool} needs ${missing.join(" and ")}. Check its input schema with t3_connector_tool, then call it again.`,
      });
    }
    return {
      connector,
      action: describeConnectorAction({ connector, tool, args: call.arguments }),
    };
  });

  /** Where the owner may have rules for an agent's work: its project, then the company that has it. */
  const placesOf = (projectId: ProjectId) =>
    resolveCompanyShell(projects, projectId).pipe(
      Effect.map((company) => [
        projectId,
        ...Option.toArray(company).flatMap(({ id }) => (id === projectId ? [] : [id])),
      ]),
      Effect.catch((cause) =>
        Effect.logWarning("t4.connector-guard.project-unreadable", { projectId, cause }).pipe(
          Effect.andThen(
            Effect.fail(
              new ConnectorError({
                reason: "storage",
                message: "Could not check what agents may do in this project. Try again.",
              }),
            ),
          ),
        ),
      ),
    );

  /** The strictest of the owner's rules for the connector: everywhere, and in each of `places`. */
  const verdictFor = Effect.fn("ConnectorGuard.verdictFor")(function* (
    connectorId: ConnectorId,
    reach: ConnectorReach,
    places: ReadonlyArray<ProjectId>,
  ) {
    const rule = (companyId: ProjectId | null) =>
      policy.evaluateAction({
        scope: companyId === null ? "personal" : "company",
        companyId,
        targetKind: "connector",
        targetId: connectorId,
        operation: reach === "read" ? "read" : "write",
        involvesFileSharing: false,
      });
    const strictness = (mode: BoundaryPolicyMode) => STRICTEST_FIRST.indexOf(mode);
    let strictest = yield* rule(null);
    for (const place of places) {
      const here = yield* rule(place);
      if (
        here.matchedRuleId !== null &&
        strictness(here.effectiveMode) < strictness(strictest.effectiveMode)
      ) {
        strictest = here;
      }
    }
    return strictest;
  });

  const review = Effect.fn("ConnectorGuard.review")(function* (call: ConnectorCall) {
    const { connector, action } = yield* describe(call);
    const places = call.projectId === null ? [] : yield* placesOf(call.projectId);
    const { decision, effectiveMode } = yield* verdictFor(call.connectorId, action.reach, places);
    if (decision === "deny") {
      return {
        _tag: "denied",
        message:
          effectiveMode === "read-only"
            ? `The user lets agents only read in ${connector.name}. Tell them if you need more.`
            : `The user turned ${connector.name} off here. Tell them if you need it, and do not look for another way in.`,
      } as const;
    }
    // A question about a draft or the owner's own calendar would only train them to say yes.
    const onlyOwnerSees = action.reach === "own" && effectiveMode === "ask-before-changes";
    return decision === "allow" || onlyOwnerSees
      ? ({ _tag: "allowed" } as const)
      : ({
          _tag: "ask",
          connector: connector.name,
          action,
          hash: yield* hashOf(call),
          work: places.at(-1) ?? null,
        } as const);
  });

  /** Puts how a request stands in the chat that asked, in place of what it said before. */
  const tell = (
    { id, sourceThreadId, createdAt }: DecisionItem,
    notice: Omit<ThreadNotices.ThreadNotice, "threadId" | "key" | "at">,
  ) =>
    sourceThreadId === null
      ? Effect.void
      : notices.post({
          ...notice,
          threadId: sourceThreadId,
          key: id,
          at: DateTime.makeUnsafe(createdAt),
        });

  const hold: ConnectorGuard["Service"]["hold"] = Effect.fn("ConnectorGuard.hold")(function* ({
    call: { connectorId, tool, arguments: args },
    review: { connector, action, hash, work },
    threadId,
    agent,
  }) {
    // An agent that asks again for the same thing gets the request that is already waiting.
    const pending = yield* policy.listDecisions({
      sourceThreadId: threadId,
      status: "pending",
      viewerRole: "owner",
    });
    const waiting = pending.find((decision) => decision.payloadHash === hash);
    if (waiting !== undefined) return waiting;
    const decision = yield* policy.enqueueDecision({
      kind: "connector-mutation",
      companyId: work,
      actorAgent: agent,
      sourceThreadId: threadId,
      targetKind: "connector",
      targetId: connectorId,
      targetLabel: connector,
      summary: action.summary,
      proposedAction: action.summary,
      payloadPreview: action.preview,
      payloadHash: hash,
      privateContent: yield* encodeHeldCall({ connectorId, tool, arguments: args }).pipe(
        Effect.orDie,
      ),
    });
    yield* tell(decision, {
      title: "Waiting for your OK",
      message: `${action.summary}? Approve or decline it in T4.`,
      level: "info",
      action: { _tag: "decide", decisionId: decision.id },
    });
    return decision;
  });

  const perform = Effect.fn("ConnectorGuard.perform")(function* (
    decision: DecisionItem,
    call: HeldCall,
  ) {
    const { connector, action } = yield* describe(call);
    // Agents can file requests in any words. Only the words T4 has for a call vouch for it.
    if (
      decision.targetId !== call.connectorId ||
      decision.targetLabel !== connector.name ||
      decision.summary !== action.summary ||
      decision.proposedAction !== action.summary ||
      decision.payloadPreview !== action.preview ||
      decision.payloadHash !== (yield* hashOf(call))
    ) {
      return yield* new DecisionQueueError({
        reason: "blocked",
        message: "It is not what you were shown.",
      });
    }
    // Claimed first, so an approval from two devices still does it once.
    const claimed = yield* policy.claimApprovedExecution({
      decisionId: decision.id,
      expectedPayloadHash: decision.payloadHash,
    });
    const result = yield* connectors.callTool(call.connectorId, call.tool, call.arguments).pipe(
      Effect.catchIf(
        ({ reason }) => reason === "unreachable",
        () =>
          new UnknownOutcome({ message: `No answer from ${connector.name}. ${MAY_HAVE_WORKED}` }),
      ),
    );
    if (result.isError) {
      return yield* new DecisionQueueError({ reason: "blocked", message: failureText(result) });
    }
    return claimed;
  });

  const settle: ConnectorGuard["Service"]["settle"] = Effect.fn("ConnectorGuard.settle")(
    function* (decision) {
      const call = heldCall(decision);
      if (call === undefined) return decision;
      const say = (title: string, message: string, level: "info" | "error") =>
        tell(decision, { title, message, level });
      if (decision.status !== "approved") {
        yield* say("Declined", `Declined: ${decision.summary}`, "info");
        return decision;
      }
      return yield* perform(decision, call).pipe(
        Effect.tap(() => say("Done", `Approved and done: ${decision.summary}`, "info")),
        Effect.catch((error) => {
          const [title, message] =
            error._tag === "UnknownOutcome"
              ? ["Not sure", error.message]
              : ["Not done", `Not done. ${error.message}`];
          // Claimed is not done: an agent that looks the request up must read what happened.
          return policy
            .noteOutcome({ decisionId: decision.id, note: message })
            .pipe(
              Effect.ignore,
              Effect.andThen(say(title, `${decision.summary}: ${message}`, "error")),
              Effect.andThen(Effect.fail(new DecisionQueueError({ reason: "blocked", message }))),
            );
        }),
      );
    },
  );

  return ConnectorGuard.of({ review, hold, settle });
});

export const layer = Layer.effect(ConnectorGuard, make);
