import * as Command from "effect/ui/Command";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { feedbackRequestFailureMessage } from "@t3tools/client-runtime/feedback-request";
import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  linkRequestTarget,
  linkRequestTargetName,
  type LinkRequestItem,
  linkPairing,
  linkPairingNotice,
  rankMachinesByHint,
  staleLinkChoices,
} from "@t3tools/client-runtime/link-request";
import {
  configuredSecretSources,
  secretRequestFailureMessage,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  AuthAccessWriteScope,
  AuthMcpClientAccess,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId, SecretReference } from "@t3tools/contracts/secretReference";
import { type SecretRequestAnswerInput } from "@t3tools/contracts/secretRequest";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { asText, messagesFor } from "../../i18n/messages.ts";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";

import * as ThreadApi from "../../services/ThreadApi.ts";
import type { SecretSource } from "../../domain/settings/AgentsModel.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import type { SessionGrantsResult } from "../settings/connections/connectionsData.ts";
import { SecretSourcePicker } from "../settings/SecretSourceInput.ts";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  CloudOff,
  Eye,
  EyeOff,
  KeyRound,
  Link as LinkIcon,
  Lock,
  MessageSquare,
  Minus,
  ShieldCheck,
  X,
} from "lucide";

import {
  Alert,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Badge,
  Button,
  Card,
  Collapsible,
  Dialog,
  Input,
  InputGroup,
  LucideIcon,
  type LucideIconNode,
  NativeSelect,
  Popover,
  RadioGroup,
  Switch,
  Tooltip,
} from "../../ui/index.ts";
import { WizardSteps } from "../../ui/WizardSteps.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { AGENTS_ACCESS_LEVELS } from "../settings/AgentsScopes.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import {
  GetLinkRequestMachines,
  type LinkMachineState,
  type LinkRequestMachine,
  LiveLinkMachineStates,
} from "../../queries/GetLinkRequestMachines.ts";
import * as Environments from "../../services/Environments.ts";
import { RegisterSecretRequestFill, secretRequestScope } from "./secretRequestFill.ts";
import { ThreadRow } from "../../domain/thread/timeline.ts";

const answerCases = {
  SucceededAnswer: {},
  FailedAnswer: { message: Schema.String },
} as const;

const Secret = Schema.Redacted(Schema.String);
/** Field name → typed value. The empty key is a request's single unnamed value. */
const SecretValues = Schema.Record(Schema.String, Secret);
const emptySecret = Redacted.make("");

export const SecretCardMessage = UiSchema.TaggedEnum({
  UpdatedValue: { key: Schema.String, value: Secret },
  /** A key pasted alone into the thread's composer, for the first empty secret field. */
  PastedValue: { value: Secret },
  /** The secret provider the answer reads from, null for a typed value. */
  PickedSource: { provider: Schema.NullOr(SecretProviderId) },
  UpdatedReference: { value: Schema.String },
  /** A click on the card outside its controls that ends no text selection. */
  ClickedCard: {},
  ToggledReveal: { key: Schema.String },
  ToggledPrivacy: { open: Schema.Boolean },
  PressedSave: {},
  PressedDecline: {},
  ...answerCases,
});

const FeedbackCardMessage = UiSchema.TaggedEnum({
  ToggledConversation: { checked: Schema.Boolean },
  ToggledReport: { open: Schema.Boolean },
  PressedAnswer: { answer: Schema.Literals(["send", "decline"]) },
  ...answerCases,
});

const LinkStep = Schema.Literals(["machine", "access"]);

const LinkCardMessage = UiSchema.TaggedEnum({
  PressedReview: {},
  RequestedCloseDialog: {},
  PickedMachine: { value: Schema.String },
  UpdatedAddress: { value: Schema.String },
  UpdatedPairingCode: { key: Schema.String, value: Secret },
  SelectedAccess: { value: AuthMcpClientAccess },
  PickedStep: { step: LinkStep },
  PressedSubmit: {},
  PressedDecline: {},
  SucceededAnswer: {},
  FailedAnswer: { message: Schema.String, mintFailed: Schema.NullOr(EnvironmentId) },
  FailedDecline: { message: Schema.String },
  /** Turns a saved machine back on, or retries its connection, so its code can be created. */
  PressedReconnect: { environmentId: EnvironmentId, enable: Schema.Boolean },
  PressedUseCode: { key: Schema.String },
});

/** apps/web LinkPairingWait's Reconnect: a retry does nothing while the machine is off. */
class ReconnectLinkMachine extends Command.Service<ReconnectLinkMachine>()(
  "t3/thread/ReconnectLinkMachine",
  { args: { environmentId: EnvironmentId, enable: Schema.Boolean } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, enable }) =>
        enable
          ? environments.setEnabled(environmentId, true).pipe(Effect.ignore)
          : environments.retry(environmentId);
    }),
  );
}

/**
 * Saves `values`, answers with `reference`, or declines with null values. The values stay
 * `Redacted` until the request is built.
 */
export class AnswerSecret extends Command.Service<AnswerSecret>()("t3/thread/AnswerSecret", {
  args: {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    values: Schema.NullOr(SecretValues),
    reference: Schema.optional(SecretReference),
  },
  success: SecretCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, turnItemId, values, reference }) =>
        api
          .answerSecret({
            threadId,
            turnItemId,
            answer:
              reference === undefined ? secretAnswer(values) : { type: "reference", reference },
          })
          .pipe(
            Effect.match({
              onSuccess: () => SecretCardMessage.SucceededAnswer(),
              onFailure: (error) =>
                SecretCardMessage.FailedAnswer({
                  message:
                    error._tag === "RequestAnswerError"
                      ? secretRequestFailureMessage(error.cause)
                      : error.message,
                }),
            }),
          );
    }),
  );
}

function secretAnswer(values: typeof SecretValues.Type | null): SecretRequestAnswerInput["answer"] {
  if (values === null) return { type: "decline" };
  const entries = Object.entries(values).map(
    ([key, value]) => [key, Redacted.value(value)] as const,
  );
  const single = entries.length === 1 ? entries[0] : undefined;
  return single !== undefined && single[0] === ""
    ? { type: "save", secret: single[1] }
    : { type: "save", values: Object.fromEntries(entries) };
}

class AnswerFeedback extends Command.Service<AnswerFeedback>()("t3/thread/AnswerFeedback", {
  args: {
    threadId: ThreadId,
    itemId: TurnItemId,
    answer: Schema.Literals(["send", "decline"]),
    includeConversation: Schema.Boolean,
  },
  success: FeedbackCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, itemId, answer, includeConversation }) =>
        api
          .answerFeedback({
            threadId: threadId,
            turnItemId: itemId,
            answer,
            ...(answer === "send" ? { includeConversation } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: () => FeedbackCardMessage.SucceededAnswer(),
              onFailure: (error) =>
                FeedbackCardMessage.FailedAnswer({
                  message:
                    error._tag === "RequestAnswerError"
                      ? feedbackRequestFailureMessage(error.cause)
                      : error.message,
                }),
            }),
          );
    }),
  );
}

/** What the dialog links: the machine picked, or the address typed in its place. */
const LinkAnswer = Schema.Union([
  Schema.TaggedStruct("Decline", {}),
  Schema.TaggedStruct("UseExisting", { environmentId: EnvironmentId }),
  Schema.TaggedStruct("Link", {
    machine: Schema.NullOr(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        urls: Schema.Array(Schema.String),
      }),
    ),
    url: Schema.String,
    access: AuthMcpClientAccess,
    pairingCode: Secret,
    /** Create the code on this machine first, instead of the one pasted. */
    mintOn: Schema.NullOr(EnvironmentId),
  }),
]);

/**
 * apps/web LinkRequestDialog's submit. The pairing code stays Redacted until the request is
 * built, and a failure's cause, which holds it, never reaches the card.
 */
class AnswerLink extends Command.Service<AnswerLink>()("t3/thread/AnswerLink", {
  args: { threadId: ThreadId, itemId: TurnItemId, answer: LinkAnswer, locale: Schema.String },
  success: LinkCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const connect = yield* T3Connect.T3Connect;
      return ({ threadId, itemId, answer, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const item = { id: itemId, threadId };
          const failed = (message: string, mintFailed: EnvironmentId | null = null) =>
            answer._tag === "Decline"
              ? LinkCardMessage.FailedDecline({ message })
              : LinkCardMessage.FailedAnswer({ message, mintFailed });
          let input: ReturnType<typeof linkRequestAnswerInput>;
          if (answer._tag === "Decline") {
            input = linkRequestAnswerInput(item, { type: "decline" });
          } else if (answer._tag === "UseExisting") {
            input = linkRequestAnswerInput(item, {
              type: "use-existing",
              environmentId: answer.environmentId,
            });
          } else {
            let code = Redacted.value(answer.pairingCode);
            if (answer.mintOn !== null) {
              const minted = yield* Effect.result(
                connect.mintPeerPairingCode(answer.mintOn, answer.access),
              );
              if (minted._tag === "Failure") {
                return failed(linkRequestFailureMessage(minted.failure, m), answer.mintOn);
              }
              code = minted.success;
            }
            input = linkRequestAnswerInput(item, {
              type: "link",
              target:
                answer.machine !== null && answer.machine.urls.length > 0
                  ? answer.machine
                  : { url: answer.url },
              access: answer.access,
              pairingCode: code,
            });
          }
          if (input === null) return failed(m(msg("Enter the address and pairing code.")));
          return yield* api.answerLink(input).pipe(
            Effect.match({
              onSuccess: () => LinkCardMessage.SucceededAnswer(),
              onFailure: (error) =>
                failed(
                  error._tag === "RequestAnswerError"
                    ? linkRequestFailureMessage(error.cause, m)
                    : error.message,
                ),
            }),
          );
        });
    }),
  );
}

/** apps/web's settled request: one work-log line, "title · status". */
function answered<M>(
  h: Html.H<M>,
  m: Messages,
  title: string,
  statusLabel: string,
  icon: LucideIconNode = Check,
  wrap = false,
  /** An agent's own words, which read in their own direction (apps/web's bdi). */
  ownWords = false,
) {
  return h.div
    .attr("data-timeline-row", "request")
    .class("group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left")
    .children(
      h.div
        .class("flex min-h-6 min-w-0 select-none items-center gap-1.5 text-sm leading-relaxed")
        .children(
          h.span
            .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
            .children(LucideIcon(h, icon, { size: 14 })),
          h.div
            // A wrapped label with no spaces still has to break, or the lane clips it unmarked.
            .class("min-w-0 flex-1 text-secondary-label", wrap ? "wrap-anywhere" : "truncate")
            .children(
              ownWords
                ? [
                    h.bdi.attr("dir", textDirection(title)).children(title),
                    statusLabel ? ` · ${m(statusLabel)}` : "",
                  ]
                : statusLabel
                  ? `${title} · ${m(statusLabel)}`
                  : title,
            ),
        ),
    );
}

const FEEDBACK_ICONS = { pending: Lock, elsewhere: Lock, sent: Check, "not-sent": Minus };

/** apps/web's settled feedback report: a work-log row that opens the report it drafted. */
function answeredFeedback(
  h: Html.H<typeof FeedbackCardMessage.Type>,
  m: Messages,
  row: Pick<
    typeof ThreadRow.cases.FeedbackRequest.Type,
    "id" | "outcome" | "statusLabel" | "fields" | "traceSummary"
  >,
  open: boolean,
) {
  return Collapsible.Root(h, {
    key: `feedback:${row.id}`,
    props: { open },
    onEmit: Collapsible.events(h, {
      onToggle: (next) => FeedbackCardMessage.ToggledReport({ open: next }),
    }),
    view: (report) =>
      report
        .root(
          h.div.attr("data-timeline-row", "request").attr("data-v2-item-type", "feedback_request"),
        )
        .children(
          report
            .trigger(
              h.button.class(
                "group/timeline-row relative flex min-h-6 w-full min-w-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-sm leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              ),
            )
            .children(
              h.span
                .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
                .children(LucideIcon(h, FEEDBACK_ICONS[row.outcome], { size: 14 })),
              h.span
                .class("min-w-0 flex-1 truncate text-secondary-label")
                .children(`${m(msg("Feedback for the T3 team"))} · ${m(row.statusLabel)}`),
              h.span
                .attr("aria-hidden", "true")
                .class("flex shrink-0 text-icon-muted")
                .children(LucideIcon(h, ChevronDown, { size: 14 })),
            ),
          report
            .panel(h.div.class("flex min-w-0 flex-col gap-2 pt-2 pb-1 pl-5"))
            ?.children(
              h.dl
                .class("grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm")
                .children(
                  row.fields.flatMap((field) => [
                    h.dt
                      .key(`${field.label}:t`)
                      .class("text-muted-foreground")
                      .children(m(field.label)),
                    h.dd
                      .key(`${field.label}:d`)
                      .class("min-w-0 wrap-anywhere text-foreground")
                      .children(m(field.value)),
                  ]),
                ),
              row.traceSummary.length > 0 &&
                h.p.class("text-xs text-muted-foreground").children(m(row.traceSummary)),
            ) ?? null,
        ),
  });
}

/** A label written as an environment variable name, the only kind worth repeating as a prefix. */
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,47}$/;

/** The host as a text link inside the reason; the full address shows on hover and focus. */
const hostLink = <M>(h: Html.H<M>, link: { readonly href: string; readonly host: string }) =>
  Tooltip.Trigger(h, {
    key: "tooltip-secret-link",
    label: link.href,
    variant: "code",
    side: "bottom",
    render: (trigger) =>
      trigger(
        h.a
          .attr("href", link.href)
          .attr("target", "_blank")
          .attr("rel", "noopener noreferrer")
          .class(
            "inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4",
          ),
      ).children(
        link.host,
        LucideIcon(h, ArrowUpRight).attr("aria-hidden", "true").attr("class", "size-3.5 shrink-0"),
      ),
  });

/**
 * apps/web useSecretRequestSources: the secret providers a single-value card can read its answer
 * from, when the server takes reference answers and this session may use them.
 */
export const secretRequestCardSources = (
  config: ServerConfig | null,
  grants: SessionGrantsResult | null,
): ReadonlyArray<SecretSource> =>
  config !== null &&
  config.featureFlags?.secretProviders === true &&
  config.secretRequestReferences === true &&
  grantsScope(grants, AuthProvidersManageScope)
    ? Record.collect(config.settings.secretProviders, (id, provider) => ({
        id,
        ...provider,
      })).filter((source) => configuredSecretSources({ [source.id]: source }).length > 0)
    : [];

const secretCardSources = (
  row: { readonly inputs: ReadonlyArray<unknown> },
  queries: {
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly grants: AsyncResult.AsyncResult<SessionGrantsResult, unknown>;
  },
): ReadonlyArray<SecretSource> =>
  // A reference answers one value, so a card with fields is always typed.
  row.inputs.length > 1
    ? []
    : secretRequestCardSources(
        Option.getOrNull(AsyncResult.value(queries.config)),
        Option.getOrNull(AsyncResult.value(queries.grants)),
      );

/** The picked provider as a request source, with its reference syntax and copy. */
const pickedSource = (
  sources: ReadonlyArray<SecretSource>,
  provider: SecretProviderId | null,
  m?: Messages,
) => {
  const source = sources.find((candidate) => candidate.id === provider);
  return source === undefined ? undefined : configuredSecretSources({ [source.id]: source }, m)[0];
};

export const SecretFieldRef = Html.ref("SecretRequestField", "input");

/** apps/web's form click: one outside the card's controls that ends no text selection. */
const WatchCardClick = Mount.makeStream("WatchSecretCardClick", { args: {} }, (node: HTMLElement) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: MouseEvent) => {
          if (!(event.target instanceof Element) || event.target.closest("input, button, a")) {
            return;
          }
          if (node.ownerDocument.getSelection()?.isCollapsed === false) return;
          Queue.offerUnsafe(queue, undefined);
        };
        node.addEventListener("click", listener);
        return listener;
      }),
      (listener) => Effect.sync(() => node.removeEventListener("click", listener)),
    ),
  ),
);

/**
 * An agent's request for a secret. The value goes to the server's secret store, never the chat.
 * The values are `Redacted`, so the Router never writes this card's state into history.
 */
export const SecretRequestCard = Html.component({
  name: "SecretRequestCard",
  props: Schema.Struct({
    ...ThreadRow.cases.SecretRequest.fields,
    /** Where the card offers its secret providers; absent, the answer is always typed. */
    environmentId: Schema.optional(EnvironmentId),
  }),
  model: Schema.Struct({
    values: SecretValues,
    /** The fields shown as typed, each by its own eye button. */
    revealed: Schema.Array(Schema.String),
    error: Schema.NullOr(Schema.String),
    /** The secret provider the answer reads from; null for a typed value. */
    provider: Schema.NullOr(SecretProviderId),
    reference: Schema.String,
    privacyOpen: Schema.Boolean,
  }),
  message: SecretCardMessage,
  reads: { i18n: I18n },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.pending && props.environmentId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) =>
        props.pending && props.environmentId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
  },
})
  .make({
    init: () => ({
      values: {},
      revealed: [],
      error: null,
      provider: null,
      reference: "",
      privacyOpen: false,
    }),
    update: {
      UpdatedValue: ($, { key, value }) =>
        $.evolve({ values: (v) => ({ ...v, [key]: value }), error: null }),
      PastedValue: ($, { value }) => {
        const index = $.props.inputs.findIndex(
          (input) =>
            input.secret && Redacted.value($.model.values[input.key] ?? emptySecret).trim() === "",
        );
        const input = $.props.inputs[index];
        if (input === undefined) return $.model;
        return $.evolve({
          values: (current) => ({ ...current, [input.key]: value }),
          error: null,
        }).run(HtmlCommand.focus(SecretFieldRef.at(String(index)), () => Component.noop));
      },
      PickedSource: ($, { provider }) => $.evolve({ provider, error: null }),
      UpdatedReference: ($, { value }) => $.evolve({ reference: value, error: null }),
      ClickedCard: ($) => {
        const source = pickedSource(secretCardSources($.props, $.queries), $.model.provider);
        const empty =
          source === undefined
            ? $.props.inputs.findIndex(
                (input) =>
                  Redacted.value($.model.values[input.key] ?? emptySecret).trim().length === 0,
              )
            : 0;
        return $.run(
          HtmlCommand.focus(SecretFieldRef.at(String(Math.max(empty, 0))), () => Component.noop),
        );
      },
      ToggledPrivacy: ($, { open }) => $.evolve({ privacyOpen: () => open }),
      ToggledReveal: ($, { key }) =>
        $.evolve({
          revealed: (keys) =>
            keys.includes(key) ? keys.filter((revealed) => revealed !== key) : [...keys, key],
        }),
      PressedSave: ($) => {
        const source = pickedSource(
          secretCardSources($.props, $.queries),
          $.model.provider,
          messagesFor($.reads.i18n.locale),
        );
        if (source !== undefined) {
          const reference = secretRequestReference(source, $.model.reference);
          return reference === undefined
            ? $.evolve({ error: source.invalidReferenceMessage })
            : $.evolve({ error: null }).run(
                AnswerSecret.make({
                  threadId: $.props.threadId,
                  turnItemId: $.props.id,
                  values: null,
                  reference,
                }),
              );
        }
        const entries = $.props.inputs.map(
          (input) =>
            [
              input.key,
              Redacted.make(Redacted.value($.model.values[input.key] ?? emptySecret).trim()),
            ] as const,
        );
        if (entries.some(([, value]) => Redacted.value(value).length === 0)) {
          return $.evolve({ error: msg("Fill in every field first.") });
        }
        return $.evolve({ error: null }).run(
          AnswerSecret.make({
            threadId: $.props.threadId,
            turnItemId: $.props.id,
            values: Object.fromEntries(entries),
          }),
        );
      },
      PressedDecline: ($) =>
        $.evolve({ error: null }).run(
          AnswerSecret.make({ threadId: $.props.threadId, turnItemId: $.props.id, values: null }),
        ),
      SucceededAnswer: ($) => $.evolve({ values: {}, reference: "" }),
      FailedAnswer: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      if (!row.pending) {
        return answered(
          h,
          m,
          row.label,
          row.statusLabel || msg("Answered"),
          row.outcome === "elsewhere" ? Lock : row.outcome === "saved" ? Check : Minus,
          true,
          true,
        );
      }
      const busy = h.isRunning(AnswerSecret);
      const multiple = row.inputs.length > 1;
      const labelDirection = textDirection(row.label);
      const inputId = (index: number) => `secret-request-${row.id}-${index}`;
      const privacyId = `secret-request-${row.id}-privacy`;
      const errorId = `secret-request-${row.id}-error`;
      const describedBy = model.error === null ? privacyId : `${privacyId} ${errorId}`;
      const valueOf = (key: string) => Redacted.value(model.values[key] ?? emptySecret);
      const sources = secretCardSources(row, h.queries);
      const source = pickedSource(sources, model.provider, m);
      const canSave =
        source === undefined
          ? row.inputs.every((input) => valueOf(input.key).trim().length > 0)
          : model.reference.trim().length > 0;
      // A label written as an environment variable name is worth repeating before the value.
      const prefix = !multiple && VARIABLE_NAME.test(row.label) ? row.label : null;
      const prefixAddon =
        prefix !== null &&
        InputGroup.Addon(h)
          .class("max-w-1/2 min-w-0 shrink-0")
          .children(
            h.p
              .class(
                "min-w-0 truncate border-e border-border pe-3 font-mono text-sm text-muted-foreground",
              )
              .children(prefix),
          );
      const referenceField = (picked: NonNullable<typeof source>) =>
        InputGroup.Root(h)
          .key("reference")
          .children(
            prefixAddon,
            InputGroup.Input(h, {
              value: model.reference,
              disabled: busy,
              invalid: model.error !== null,
              onUpdate: (value) => SecretCardMessage.UpdatedReference({ value }),
            })
              .ref(SecretFieldRef.at("0"))
              .attr("id", inputId(0))
              .attr("autocomplete", "off")
              .attr("autocorrect", "off")
              .attr("autocapitalize", "off")
              .attr("spellcheck", "false")
              .class("font-mono")
              .attr("placeholder", picked.referencePlaceholder)
              .attr("aria-describedby", describedBy),
          );
      const field = (input: (typeof row.inputs)[number], index: number) => {
        const revealed = model.revealed.includes(input.key);
        const control = InputGroup.Root(h)
          .key(`field:${input.key || "value"}`)
          .children(
            prefixAddon,
            InputGroup.Input(h, {
              value: valueOf(input.key),
              disabled: busy,
              invalid: model.error !== null,
              onUpdate: (value) =>
                SecretCardMessage.UpdatedValue({ key: input.key, value: Redacted.make(value) }),
            })
              .ref(SecretFieldRef.at(String(index)))
              .attr("id", inputId(index))
              // A CSS-masked text field still exposes its value to screen readers.
              .attr("type", input.secret && !revealed ? "password" : "text")
              .attr("autocomplete", "off")
              .attr("autocorrect", "off")
              .attr("autocapitalize", "off")
              .attr("spellcheck", "false")
              .attr("data-1p-ignore", "")
              .attr("data-lpignore", "true")
              .attr("data-bwignore", "")
              // Edge adds its own reveal button to password inputs; this field has its own toggle.
              .class("[&::-ms-reveal]:hidden")
              .attr("placeholder", m(input.placeholder))
              .attr("aria-describedby", describedBy),
            input.secret &&
              InputGroup.Addon(h, { align: "end" }).children(
                Button(h, {
                  variant: "ghost",
                  size: "icon-xs",
                  disabled: busy,
                  onPress: SecretCardMessage.ToggledReveal({ key: input.key }),
                })
                  .attr("aria-label", m(msg`Show ${{ label: input.label }}`))
                  .attr("aria-pressed", revealed ? "true" : "false")
                  // Keep focus, and the caret, in the input.
                  .on("pointerdown", () => undefined, { preventDefault: "always" })
                  .children(LucideIcon(h, revealed ? EyeOff : Eye).attr("aria-hidden", "true")),
              ),
          );
        return multiple
          ? h.div
              .key(input.key || "value")
              .class("flex min-w-0 flex-col gap-1")
              .children(
                h.label
                  .attr("for", inputId(index))
                  .attr("dir", input.labelDirection)
                  .class("px-1 text-xs font-medium wrap-anywhere text-muted-foreground")
                  .children(input.label),
                control,
              )
          : control;
      };
      const titleClass = "flex-1 truncate text-sm font-medium text-foreground";
      return h.div
        .attr("role", "group")
        .attr("aria-label", m(msg`Secret request: ${{ label: row.label }}`))
        .attr("data-v2-item-type", "secret_request")
        .class("flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1")
        .onMount(WatchCardClick({}).pipe(Mount.map(() => SecretCardMessage.ClickedCard())))
        .children(
          h.div.class("flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5").children(
            row.environmentId !== undefined &&
              h.span
                .key("paste-target")
                .class("hidden")
                .onMount(
                  RegisterSecretRequestFill({
                    scope: secretRequestScope(row.environmentId, row.threadId),
                    accepts:
                      !busy &&
                      source === undefined &&
                      row.inputs.some((input) => input.secret && valueOf(input.key).trim() === ""),
                  }).pipe(Mount.map((value) => SecretCardMessage.PastedValue({ value }))),
                ),
            LucideIcon(h, KeyRound)
              .attr("aria-hidden", "true")
              .attr("class", "size-4 shrink-0 text-warning"),
            multiple
              ? h.p.attr("dir", labelDirection).class(titleClass).children(row.label)
              : h.label
                  .attr("for", inputId(0))
                  .attr("dir", labelDirection)
                  .class(titleClass)
                  .children(row.label),
            h.span.attr("id", privacyId).class("sr-only").children(m(row.privacyNote)),
            Popover.Root(h, {
              key: "privacy",
              props: { open: model.privacyOpen, side: "top", align: "end" },
              onEmit: Popover.events(h, {
                onOpen: () => SecretCardMessage.ToggledPrivacy({ open: true }),
                onClose: () => SecretCardMessage.ToggledPrivacy({ open: false }),
              }),
              view: (popover) =>
                h.span.class("contents").children(
                  popover
                    .trigger({ element: h.button, openOnHover: true })
                    .attr("type", "button")
                    .attr("aria-describedby", privacyId)
                    .class("-mx-1 max-w-3/5")
                    .children(
                      h.span
                        .class(
                          "flex min-h-6 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground",
                        )
                        .children(
                          LucideIcon(h, ShieldCheck)
                            .attr("aria-hidden", "true")
                            .attr("class", "size-3.5 shrink-0"),
                          h.span.class("truncate").children(m(row.privacyLabel)),
                        ),
                    ),
                  Popover.Content(h, popover, {
                    popupClass: "w-64 max-w-[calc(100vw-2rem)]",
                    popupAttributes: { "aria-label": row.label },
                    children: [
                      h.p
                        .attr("dir", labelDirection)
                        .class("text-sm font-medium wrap-anywhere")
                        .children(row.label),
                      h.p.class("text-xs text-muted-foreground").children(m(row.privacyNote)),
                    ],
                  }),
                ),
            }),
          ),
          h.div
            .class(
              "flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5",
            )
            .children(
              (row.reasonBefore !== "" || row.link !== null) &&
                h.p
                  .attr("dir", textDirection(`${row.reasonBefore}${row.reasonAfter}`))
                  .class(
                    "min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground",
                  )
                  .children(
                    row.reasonBefore,
                    row.link !== null && hostLink(h, row.link),
                    row.reasonAfter,
                  ),
              multiple &&
                h.div.class("flex min-w-0 flex-col gap-2").children(row.inputs.map(field)),
              h.div.class("flex min-w-0 flex-wrap items-center gap-1.5").children(
                sources.length > 0 &&
                  SecretSourcePicker(h, {
                    key: "source",
                    props: {
                      sources,
                      label: row.label,
                      provider: source === undefined ? null : source.id,
                      disabled: busy,
                    },
                    onEmit: ({ provider }) => SecretCardMessage.PickedSource({ provider }),
                  }),
                !multiple &&
                  h.div
                    .class(prefix !== null ? "min-w-0 grow basis-72" : "min-w-40 flex-1")
                    .children(
                      source === undefined ? row.inputs.map(field) : referenceField(source),
                    ),
                // One group, so a narrow pane wraps both buttons together.
                h.div
                  .class("ms-auto flex max-w-full flex-wrap items-center justify-end gap-1")
                  .children(
                    Button(h, {
                      disabled: busy || !canSave,
                      onPress: SecretCardMessage.PressedSave(),
                    }).children(m(msg("Save securely"))),
                    Button(h, {
                      variant: "ghost-muted",
                      disabled: busy,
                      onPress: SecretCardMessage.PressedDecline(),
                    }).children(m(msg("Decline"))),
                  ),
              ),
              model.error !== null &&
                h.p
                  .attr("id", errorId)
                  .attr("role", "alert")
                  .class("px-1 text-xs text-destructive")
                  .children(m(model.error)),
            ),
        );
    },
  })
  .pipe(Component.provide([AnswerSecret.layer, LiveServerConfig.layer, GetSessionGrants.layer]));

/** A report the agent drafted for T3 Code's maintainers; nothing is sent until the user says so. */
export const FeedbackRequestCard = Html.component({
  name: "FeedbackRequestCard",
  /** `canAnswer`: false for a viewer who can see the report but not send or decline it. */
  props: Schema.Struct({ ...ThreadRow.cases.FeedbackRequest.fields, canAnswer: Schema.Boolean }),
  model: Schema.Struct({
    includeConversation: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** A settled report's preview is open. */
    open: Schema.Boolean,
  }),
  message: FeedbackCardMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ includeConversation: false, error: null, open: false }),
    update: {
      ToggledConversation: ($, { checked }) => $.evolve({ includeConversation: checked }),
      ToggledReport: ($, { open }) => $.evolve({ open }),
      PressedAnswer: ($, { answer }) =>
        $.evolve({ error: null }).run(
          AnswerFeedback.make({
            threadId: $.props.threadId,
            itemId: $.props.id,
            answer,
            includeConversation: $.model.includeConversation,
          }),
        ),
      SucceededAnswer: ($) => $,
      FailedAnswer: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      if (!row.pending) return answeredFeedback(h, m, row, model.open);
      const disabled = h.isRunning(AnswerFeedback) || !row.canAnswer;
      // apps/web PendingFeedbackRequest: the title, then the preview and consent in one inner card.
      return Card.Root(h)
        .attr("aria-label", m(msg("Feedback for the T3 team")))
        .attr("data-v2-item-type", "feedback_request")
        .class("min-w-0 border-border/60 p-1")
        .children(
          h.div
            .class("flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1")
            .children(
              h.span
                .class("flex shrink-0 text-icon-muted")
                .children(LucideIcon(h, MessageSquare, { size: 16 })),
              h.h3
                .class("min-w-0 flex-1 text-sm font-medium text-foreground")
                .children(m(msg("Send this report to the T3 team?"))),
            ),
          h.div
            .attr("data-feedback-consent", "")
            .class(
              "flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5",
            )
            .children(
              h.p
                .class("min-w-0 px-1 text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "This is everything that leaves your machine. Nothing is sent unless you press Send.",
                    ),
                  ),
                ),
              row.conversationHint !== null &&
                h.label.class("flex min-w-0 items-center justify-between gap-3 px-1").children(
                  h.span
                    .class("flex min-w-0 flex-col")
                    .children(
                      h.span
                        .class("text-sm text-foreground")
                        .children(m(msg("Include the conversation"))),
                      h.span
                        .class("text-xs text-muted-foreground")
                        .children(m(row.conversationHint)),
                    ),
                  Switch(h, {
                    checked: model.includeConversation,
                    size: "sm",
                    disabled,
                    label: m(msg("Include the conversation")),
                    onCheckedChange: (checked) =>
                      FeedbackCardMessage.ToggledConversation({ checked }),
                  }),
                ),
              h.div
                .class("flex min-w-0 flex-col gap-2 px-1")
                .children(
                  h.dl
                    .class("grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm")
                    .children(
                      row.fields.flatMap((field) => [
                        h.dt
                          .key(`${field.label}:t`)
                          .class("text-muted-foreground")
                          .children(m(field.label)),
                        h.dd
                          .key(`${field.label}:d`)
                          .class("min-w-0 wrap-anywhere text-foreground")
                          .children(m(field.value)),
                      ]),
                    ),
                  row.traceSummary.length > 0 &&
                    h.p.class("text-xs text-muted-foreground").children(m(row.traceSummary)),
                ),
              model.error !== null
                ? h.p
                    .attr("role", "alert")
                    .class("px-1 text-xs text-destructive")
                    .children(m(model.error))
                : !row.canAnswer &&
                    h.p
                      .class("px-1 text-xs text-muted-foreground")
                      .children(
                        m(
                          msg(
                            "Only someone who can run agents on this machine can send or decline it.",
                          ),
                        ),
                      ),
              h.div.class("flex flex-wrap items-center justify-end gap-1").children(
                Button(h, {
                  disabled,
                  onPress: FeedbackCardMessage.PressedAnswer({ answer: "send" }),
                }).children(m(msg("Send"))),
                Button(h, {
                  variant: "ghost-muted",
                  disabled,
                  onPress: FeedbackCardMessage.PressedAnswer({ answer: "decline" }),
                }).children(m(msg("Don't send"))),
              ),
            ),
        );
    },
  })
  .pipe(Component.provide(AnswerFeedback.layer));

const ACCESS_OPTIONS: ReadonlyArray<{
  readonly value: AuthMcpClientAccess;
  readonly label: string;
}> = [
  { value: "read-only", label: msg("Read only") },
  {
    value: "approval-required",
    label: asText(msg({ context: "permission mode, agent asks before acting" })`Supervised`),
  },
  { value: "auto-accept-edits", label: msg("Auto-accept edits") },
  {
    value: "auto",
    label: asText(msg({ context: "permission mode, provider approves routine actions" })`Auto`),
  },
  { value: "full-access", label: msg("Full access") },
];

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (row: { readonly url: string; readonly targetEnvironmentId: unknown }) =>
  row.targetEnvironmentId === null && row.url === "";

/** The request as client-runtime's link-request helpers read it. */
const linkItem = (row: typeof ThreadRow.cases.LinkRequest.Type) => ({
  ...(row.url === "" ? {} : { url: row.url }),
  ...(row.targetEnvironmentId === null ? {} : { environmentId: row.targetEnvironmentId }),
  ...(row.hint === null ? {} : { hint: row.hint }),
});

const LINK_ICONS = { linked: Check, failed: X, declined: Minus, ended: Minus };

const LinkCardModel = Schema.Struct({
  open: Schema.Boolean,
  step: LinkStep,
  /** Null until the user picks; until then the named machine or the hint's best match is. */
  choice: Schema.NullOr(Schema.String),
  /** Null until edited, so it shows the address the agent gave. */
  address: Schema.NullOr(Schema.String),
  access: Schema.NullOr(AuthMcpClientAccess),
  /** Kept with the target it was pasted for, so it never goes to another machine or address. */
  pasted: Schema.Struct({ key: Schema.String, code: Secret }),
  /** Machines whose code could not be created, so the dialog asks for one instead. */
  mintFailed: Schema.Array(EnvironmentId),
  /** The target the user chose to paste a code for while this app could not create one. */
  manualFor: Schema.NullOr(Schema.String),
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type LinkCardModel = typeof LinkCardModel.Type;

const closedLink = (model: LinkCardModel): LinkCardModel => ({
  ...model,
  open: false,
  step: "machine",
  choice: null,
  address: null,
  access: null,
  pasted: { key: "", code: emptySecret },
  mintFailed: [],
  manualFor: null,
  busy: false,
  error: null,
});

/** What the dialog has picked, from the row, the model and the machines it can offer. */
const linkState = (
  row: typeof ThreadRow.cases.LinkRequest.Type,
  model: LinkCardModel,
  listed: ReadonlyArray<LinkRequestMachine>,
  live: ReadonlyArray<LinkMachineState>,
  m: Messages,
) => {
  const item = linkItem(row);
  const pickMachine = picksMachine(row);
  const states = new Map(live.map((state) => [state.environmentId, state]));
  const machines: ReadonlyArray<
    LinkRequestMachine & LinkableMachine & { readonly access: LinkMachineState["access"] }
  > = rankMachinesByHint(
    listed.map((machine) => {
      const state = states.get(machine.environmentId);
      return {
        ...machine,
        // The listing is a snapshot; a machine reconnected since is connected now.
        connected: state === undefined ? machine.connected : state.connection.phase === "connected",
        saved:
          state === undefined ? null : { enabled: state.enabled, connection: state.connection },
        access: state?.access ?? (machine.mintable ? "granted" : "denied"),
      };
    }),
    item.hint,
  );
  const selected = model.choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(item, machines, selected, m);
  const targetName = target.kind === "machine" ? target.label : linkRequestTargetName(item, m);
  const machine =
    target.kind === "machine"
      ? machines.find((candidate) => candidate.environmentId === target.environmentId)
      : undefined;
  const unnamed = row.url === "" && machine === undefined;
  const needsAddress =
    target.kind === "address" || (target.kind === "machine" && target.urls.length === 0);
  const address = model.address ?? row.url;
  const targetKey = `${machine?.environmentId ?? target.kind}\n${needsAddress ? address.trim() : ""}`;
  const pairingCode = model.pasted.key === targetKey ? Redacted.value(model.pasted.code) : "";
  const useExisting = target.kind === "machine" && target.linked;
  const pairingInput = {
    machine,
    needsAddress,
    prepared: true,
    access: machine?.access ?? "denied",
    mintFailed: machine !== undefined && model.mintFailed.includes(machine.environmentId),
    pasted: pairingCode.trim().length > 0,
    pasteChosen: model.manualFor === targetKey,
  };
  // apps/web drops these choices as the machine comes and goes; here they lapse while stale.
  const stale = staleLinkChoices(pairingInput);
  const pairing = linkPairing({
    ...pairingInput,
    mintFailed: pairingInput.mintFailed && !stale.mintFailed,
    pasteChosen: pairingInput.pasteChosen && !stale.pasteChosen,
  });
  const canMint = pairing.kind === "mint";
  const waiting = pairing.kind === "checking" || pairing.kind === "unavailable" ? pairing : null;
  // An address the agent gave is already filled in; only one the user must type is asked for.
  const asksAddress = needsAddress && row.url === "";
  const steps: ReadonlyArray<typeof LinkStep.Type> =
    pickMachine || asksAddress ? ["machine", "access"] : ["access"];
  const current = steps.includes(model.step) ? model.step : "access";
  const machineReady =
    target.kind !== "none" && (useExisting || !needsAddress || address.trim().length > 0);
  const ready = machineReady && (useExisting || canMint || pairingCode.trim().length > 0);
  const finishesHere = current === "access" || useExisting;
  return {
    pickMachine,
    machines,
    selected,
    target,
    targetName,
    machine,
    unnamed,
    needsAddress,
    address,
    targetKey,
    pairingCode,
    useExisting,
    canMint,
    pairing,
    waiting,
    asksAddress,
    steps,
    current,
    machineReady,
    ready,
    finishesHere,
    access:
      model.access ??
      linkRequestDefaultAccess(
        row.requestedAccess === ""
          ? {}
          : { requestedAccess: row.requestedAccess as AuthMcpClientAccess },
      ),
  };
};

/**
 * apps/web LinkRequestCard: an agent's request to link another environment. The user picks the
 * machine and the access in a dialog; the pairing code lives only in that dialog's state and the
 * request, and is never logged, toasted or kept in history.
 */
export const LinkRequestCard = Html.component({
  name: "LinkRequestCard",
  props: Schema.Struct({
    ...ThreadRow.cases.LinkRequest.fields,
    /** The thread's environment, where the answer is written; absent, the card can't answer. */
    environmentId: Schema.optional(EnvironmentId),
  }),
  model: LinkCardModel,
  message: LinkCardMessage,
  reads: { i18n: I18n },
  queries: {
    grants: {
      query: GetSessionGrants,
      args: ({ props }) =>
        props.pending && props.environmentId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    machines: {
      query: GetLinkRequestMachines,
      args: ({ props, model }) =>
        model.open && props.environmentId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    live: {
      query: LiveLinkMachineStates,
      args: ({ props, model }) =>
        model.open && props.environmentId !== undefined ? {} : undefined,
      restore: false,
    },
  },
  restore: (model) => closedLink(model),
})
  .make({
    init: () =>
      closedLink({
        open: false,
        step: "machine",
        choice: null,
        address: null,
        access: null,
        pasted: { key: "", code: emptySecret },
        mintFailed: [],
        manualFor: null,
        busy: false,
        error: null,
      }),
    update: {
      PressedReview: ($) => $.evolve({ open: true, error: null }),
      // An answer that lands after a close would still link, and would close a reopened dialog.
      RequestedCloseDialog: ($) => ($.model.busy ? $.model : closedLink($.model)),
      PickedMachine: ($, { value }) => $.evolve({ choice: value, error: null }),
      UpdatedAddress: ($, { value }) => $.evolve({ address: value }),
      UpdatedPairingCode: ($, { key, value }) => $.evolve({ pasted: { key, code: value } }),
      SelectedAccess: ($, { value }) => $.evolve({ access: value }),
      PickedStep: ($, { step }) => $.evolve({ step, error: null }),
      PressedSubmit: ($) => {
        if ($.model.busy) return $.model;
        const state = linkState(
          $.props,
          $.model,
          Option.getOrElse(AsyncResult.value($.queries.machines), () => []),
          Option.getOrElse(AsyncResult.value($.queries.live), () => []),
          messagesFor($.reads.i18n.locale),
        );
        if (!state.finishesHere) {
          return state.machineReady ? $.evolve({ step: "access", error: null }) : $.model;
        }
        if (!state.ready || state.target.kind === "none") return $.model;
        const answer: typeof LinkAnswer.Type =
          state.target.kind === "machine" && state.target.linked
            ? { _tag: "UseExisting", environmentId: state.target.environmentId }
            : {
                _tag: "Link",
                machine:
                  state.target.kind === "machine"
                    ? {
                        environmentId: state.target.environmentId,
                        label: state.target.label,
                        urls: [...state.target.urls],
                      }
                    : null,
                url: state.address,
                access: state.access,
                pairingCode: Redacted.make(state.pairingCode),
                mintOn: state.canMint ? (state.machine?.environmentId ?? null) : null,
              };
        return $.evolve({ busy: true, error: null }).run(
          AnswerLink.make({
            threadId: $.props.threadId,
            itemId: $.props.id,
            answer,
            locale: $.reads.i18n.locale,
          }),
        );
      },
      PressedDecline: ($) =>
        $.model.busy
          ? $.model
          : $.evolve({ busy: true, error: null }).run(
              AnswerLink.make({
                threadId: $.props.threadId,
                itemId: $.props.id,
                answer: { _tag: "Decline" },
                locale: $.reads.i18n.locale,
              }),
            ),
      // The card switches to its answered row once the item updates.
      SucceededAnswer: ($) => closedLink($.model),
      FailedAnswer: ($, { message, mintFailed }) =>
        $.evolve({
          busy: false,
          error: message,
          mintFailed: (failed) => (mintFailed === null ? failed : [...failed, mintFailed]),
        }),
      FailedDecline: ($, { message }) => $.evolve({ busy: false, error: message }),
      PressedReconnect: ($, { environmentId, enable }) =>
        $.evolve({
          mintFailed: (failed) => failed.filter((id) => id !== environmentId),
          manualFor: null,
          error: null,
        }).run(ReconnectLinkMachine.make({ environmentId, enable }).pipe(Command.asNoop)),
      PressedUseCode: ($, { key }) => $.evolve({ manualFor: key }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      const item = linkItem(row);
      const display = linkRequestDisplay(
        {
          linkStatus: row.linkStatus as LinkRequestItem["linkStatus"],
          ...item,
          ...(row.linkedLabel === null ? {} : { linkedLabel: row.linkedLabel }),
          ...(row.linkedAccess === null
            ? {}
            : { linkedAccess: row.linkedAccess as AuthMcpClientAccess }),
          ...(row.failure === null ? {} : { failure: row.failure }),
        },
        row.local ? "local" : "inherited",
        (access) => m(ACCESS_OPTIONS.find((option) => option.value === access)?.label ?? access),
        m,
      );
      const targetName = linkRequestTargetName(item, m);
      if (display.kind !== "pending") {
        return answered(
          h,
          m,
          display.label,
          "",
          display.kind === "answered" ? LINK_ICONS[display.outcome] : LinkIcon,
        );
      }
      // A request this viewer can't answer, such as a shared thread's: who it waits for.
      if (!row.pending) {
        return answered(h, m, m(msg`Link ${{ targetName }}`), row.statusLabel, LinkIcon);
      }
      const canAnswer = grantsScope(
        Option.getOrNull(AsyncResult.value(h.queries.grants)),
        AuthAccessWriteScope,
      );
      const title =
        row.url === ""
          ? m(msg("Link a machine to this environment"))
          : m(msg`Link ${{ target: targetName }} to this environment`);
      return Card.Root(h)
        .attr("aria-label", title)
        .class("gap-3 p-4")
        .children(
          h.div
            .class("flex min-w-0 flex-col gap-1")
            .children(
              h.p.class("text-sm font-medium text-foreground").children(title),
              row.reason.trim().length > 0 &&
                h.p
                  .attr("dir", textDirection(row.reason))
                  .class("text-sm text-muted-foreground")
                  .children(row.reason),
            ),
          !model.open &&
            model.error !== null &&
            h.p.attr("role", "alert").class("text-xs text-destructive").children(model.error),
          canAnswer
            ? h.div.class("flex min-w-0 items-center justify-end gap-2").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  disabled: model.busy,
                  onPress: LinkCardMessage.PressedDecline(),
                }).children(m(msg("Decline"))),
                Button(h, {
                  size: "xs",
                  disabled: model.busy,
                  onPress: LinkCardMessage.PressedReview(),
                }).children(picksMachine(row) ? m(msg("Choose machine…")) : m(msg("Review link…"))),
              )
            : AsyncResult.isSuccess(h.queries.grants) || row.environmentId === undefined
              ? h.p
                  .class("text-xs text-muted-foreground")
                  .children(m(msg("Only a session that manages access here can answer this.")))
              : null,
          model.open &&
            LinkRequestDialog(
              h,
              row,
              model,
              linkState(
                row,
                model,
                Option.getOrElse(AsyncResult.value(h.queries.machines), () => []),
                Option.getOrElse(AsyncResult.value(h.queries.live), () => []),
                m,
              ),
              m,
            ),
        );
    },
  })
  .pipe(
    Component.provide([
      AnswerLink.layer,
      GetSessionGrants.layer,
      GetLinkRequestMachines.layer,
      LiveLinkMachineStates.layer,
      ReconnectLinkMachine.layer,
    ]),
  );

const T3_CONNECT_NAME = "T3 Connect";

/** apps/web LinkMachineBadge: linked already, or how this app knows a machine it is not on. */
const LinkMachineBadge = <M>(
  h: Html.H<M>,
  machine: { readonly linked: boolean; readonly connected: boolean; readonly connectOnly: boolean },
  m: Messages,
) =>
  machine.linked
    ? Badge(h, { variant: "success", size: "sm" }).children(m(msg("Linked")))
    : machine.connected
      ? undefined
      : Badge(h, { variant: "outline", size: "sm" }).children(
          machine.connectOnly ? T3_CONNECT_NAME : m(msg("Not connected")),
        );

/** apps/web LinkPairingWait: why a saved machine can't create its code yet, and Reconnect. */
const LinkPairingWait = (
  h: Html.H<typeof LinkCardMessage.Type>,
  machine: LinkableMachine,
  pairing: Extract<ReturnType<typeof linkPairing>, { kind: "checking" | "unavailable" }>,
  disabled: boolean,
  /** The target a pasted code would be for; null where a code can't be used yet. */
  useCodeFor: string | null,
  m: Messages,
) => {
  const notice = linkPairingNotice(pairing, machine, m);
  const turnedOff = pairing.kind === "unavailable" && pairing.reason === "disabled";
  return h.div.class("space-y-1.5").children(
    Alert(h, { variant: pairing.kind === "unavailable" ? "warning" : "default" }).children(
      AlertLayout(h, {
        ...(pairing.kind === "unavailable" ? { icon: LucideIcon(h, CloudOff, { size: 16 }) } : {}),
        content: [
          AlertTitle(h).children(notice.title),
          notice.detail === null ? null : AlertDescription(h).children(notice.detail),
        ],
        ...(notice.reconnect
          ? {
              action: Button(h, {
                size: "xs",
                variant: "outline",
                disabled,
                onPress: LinkCardMessage.PressedReconnect({
                  environmentId: machine.environmentId,
                  enable: machine.saved?.enabled === false,
                }),
              }).children(turnedOff ? m(msg("Turn on")) : m(msg("Reconnect"))),
            }
          : {}),
      }),
    ),
    useCodeFor === null
      ? null
      : Button(h, {
          size: "xs",
          variant: "ghost-muted",
          disabled,
          onPress: LinkCardMessage.PressedUseCode({ key: useCodeFor }),
        }).children(m(msg("Use a pairing code instead"))),
  );
};

/** apps/web LinkRequestDialog: where to link, then what agents may do there. */
const LinkRequestDialog = (
  h: Html.H<typeof LinkCardMessage.Type>,
  row: typeof ThreadRow.cases.LinkRequest.Type,
  model: LinkCardModel,
  state: ReturnType<typeof linkState>,
  m: Messages,
) => {
  const { target, targetName } = state;
  const busy = model.busy;
  const stepIndex = state.steps.indexOf(state.current);
  return Dialog.Root(h, {
    key: "link-request",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => LinkCardMessage.RequestedCloseDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              state.pickMachine || state.unnamed
                ? m(msg("Link a machine"))
                : m(msg`Link ${{ targetName }}`),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Agents here can then launch, message and wait on threads there. Revoke it in that machine's Sharing & access.",
                ),
              ),
            ),
            state.steps.length > 1 && !state.useExisting
              ? WizardSteps(h, {
                  steps: [
                    m(msg({ context: "wizard step title" })`Machine`),
                    m(msg({ context: "wizard step title" })`Access`),
                  ],
                  currentStep: stepIndex,
                  resolve: m,
                  isStepDisabled: (index) => busy || (index === 1 && !state.machineReady),
                  onStepChange: (index) =>
                    LinkCardMessage.PickedStep({ step: state.steps[index] ?? state.current }),
                })
              : null,
          ),
          Dialog.Panel(h, { variant: "wizard" }).children(
            h.form
              .attr("autocomplete", "off")
              .class("space-y-4")
              .on("submit", LinkCardMessage.PressedSubmit())
              .children(
                state.current === "machine"
                  ? [
                      state.pickMachine &&
                        RadioGroup.List(h, {
                          key: "link-machine",
                          label: m(
                            msg({
                              context: "label for a list of machines to choose from",
                            })`Machine`,
                          ),
                          value: state.selected,
                          disabled: busy,
                          options: [
                            ...state.machines.map((machine) => ({
                              value: machine.environmentId as string,
                              label: machine.label,
                              icon: MachineIcon(h, machine.machine, 16),
                              badge: LinkMachineBadge(h, machine, m),
                            })),
                            { value: ANOTHER_ADDRESS, label: m(msg("Another address…")) },
                          ],
                          onChange: (value) => LinkCardMessage.PickedMachine({ value }),
                        }),
                      state.asksAddress &&
                        h.label.class("block space-y-1.5").children(
                          h.span
                            .class("block text-xs font-medium text-foreground")
                            .children(m(msg("Address"))),
                          Input(h, {
                            value: state.address,
                            disabled: busy,
                            onUpdate: (value) => LinkCardMessage.UpdatedAddress({ value }),
                          })
                            .attr("placeholder", "https://machine.tailnet.ts.net")
                            .attr("aria-label", m(msg("Address")))
                            .attr("spellcheck", "false"),
                          target.kind === "machine" &&
                            h.span
                              .class("block text-xs text-muted-foreground")
                              .children(
                                state.unnamed
                                  ? m(
                                      msg(
                                        "This app has no address for a machine that another machine can reach. Enter its https or Tailscale address.",
                                      ),
                                    )
                                  : m(
                                      msg`This app has no address for ${{ machine: target.label }} that another machine can reach. Enter its https or Tailscale address.`,
                                    ),
                              ),
                        ),
                      // Reconnecting may find an address, so it is offered before one is asked for.
                      state.asksAddress &&
                        !state.machineReady &&
                        state.waiting !== null &&
                        state.machine !== undefined &&
                        LinkPairingWait(h, state.machine, state.waiting, busy, null, m),
                    ]
                  : [
                      row.url !== "" &&
                        target.kind === "machine" &&
                        h.p.class("truncate text-xs text-muted-foreground").children(row.url),
                      ...(state.useExisting
                        ? []
                        : [
                            state.canMint
                              ? null
                              : state.waiting !== null && state.machine !== undefined
                                ? LinkPairingWait(
                                    h,
                                    state.machine,
                                    state.waiting,
                                    busy,
                                    state.targetKey,
                                    m,
                                  )
                                : h.label.class("block space-y-1.5").children(
                                    h.span
                                      .class("block text-xs font-medium text-foreground")
                                      .children(m(msg("Pairing code"))),
                                    Input(h, {
                                      value: state.pairingCode,
                                      disabled: busy,
                                      onUpdate: (value) =>
                                        LinkCardMessage.UpdatedPairingCode({
                                          key: state.targetKey,
                                          value: Redacted.make(value),
                                        }),
                                    })
                                      .attr("data-broadcast-field", "")
                                      .attr("aria-label", m(msg("Pairing code")))
                                      .attr("placeholder", m(msg("Paste the code")))
                                      .attr("autocomplete", "one-time-code")
                                      .attr("spellcheck", "false"),
                                    state.pairing.kind === "manual" &&
                                      state.pairing.denied &&
                                      h.span
                                        .class("block text-xs text-muted-foreground")
                                        .children(
                                          m(
                                            msg`Your session on ${{ targetName }} cannot create pairing codes.`,
                                          ),
                                        ),
                                    h.span
                                      .class("block text-xs text-muted-foreground")
                                      .children(
                                        state.unnamed
                                          ? m(
                                              msg(
                                                "Create a link on a machine: Settings → Sharing & access → Clients → Create link, then paste its code here.",
                                              ),
                                            )
                                          : m(
                                              msg`Create a link on ${{ targetName }}: Settings → Sharing & access → Clients → Create link, then paste its code here.`,
                                            ),
                                      ),
                                  ),
                            linkAccessPicker(h, m, state.access, busy),
                          ]),
                    ],
                state.useExisting &&
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      m(
                        msg`This environment is already linked to ${{ targetName }}. The agent can use that link as it is; change its access in Settings → Environments.`,
                      ),
                    ),
                model.error !== null &&
                  h.p.attr("role", "alert").class("text-xs text-destructive").children(model.error),
              ),
          ),
          Dialog.Footer(h).children(
            state.current === "access" && state.steps.length > 1
              ? Button(h, {
                  variant: "outline",
                  disabled: busy,
                  onPress: LinkCardMessage.PickedStep({ step: "machine" }),
                }).children(m(msg("Back")))
              : Button(h, {
                  variant: "outline",
                  disabled: busy,
                  onPress: LinkCardMessage.RequestedCloseDialog(),
                }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: busy || (state.finishesHere ? !state.ready : !state.machineReady),
              onPress: LinkCardMessage.PressedSubmit(),
            }).children(
              busy
                ? m(msg("Linking…"))
                : state.useExisting
                  ? m(msg("Use this link"))
                  : state.finishesHere
                    ? m(msg({ context: "verb, button that links two machines" })`Link`)
                    : m(msg("Continue")),
            ),
          ),
        ],
      }),
  });
};

/** apps/web LinkAccessPicker: what agents here may do in an environment being linked. */
const linkAccessPicker = (
  h: Html.H<typeof LinkCardMessage.Type>,
  m: Messages,
  access: AuthMcpClientAccess,
  disabled: boolean,
) => {
  const selected = AGENTS_ACCESS_LEVELS.find((level) => level.access === access);
  return h.div.class("space-y-1.5").children(
    NativeSelect(h, {
      label: m(msg("What agents here may do there")),
      value: access,
      size: "sm",
      disabled,
      options: AGENTS_ACCESS_LEVELS.map((level) => ({
        value: level.access,
        label: m(level.label),
      })),
      onChange: (value) => LinkCardMessage.SelectedAccess({ value }),
    }),
    h.p
      .class("text-xs text-muted-foreground")
      .children(
        `${selected === undefined ? "" : m(selected.description)} ${m(
          msg(
            "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.",
          ),
        )}`,
      ),
  );
};
