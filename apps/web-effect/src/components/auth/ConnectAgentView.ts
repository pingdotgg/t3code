import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { managedRuntimeModeCeilingMessage } from "@t3tools/client-runtime/contract-labels";
import {
  AuthMcpApprovalDetails,
  AuthMcpClientAccess,
  isRuntimeModeAbove,
  parseMcpApprovalCode,
  type AuthMcpApprovalDecision,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import { StandalonePage, StandalonePageHeader } from "./standalonePage.ts";
import { Alert, Button, Input, PlainButton, Spinner } from "../../ui/index.ts";

const ARM_DELAY = "700 millis";
const UNSAFE_REDIRECT = msg("The environment returned an address this page will not open.");

export const ACCESS_CONFIG: Record<
  AuthMcpClientAccess,
  { readonly label: string; readonly description: string }
> = {
  "read-only": {
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
  },
  "approval-required": {
    label: msg("Supervised", { $context: "permission mode, agent asks before acting" }),
    description: msg("Ask before commands and file changes."),
  },
  "auto-accept-edits": {
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  auto: {
    label: msg("Auto", { $context: "permission mode, provider approves routine actions" }),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  "full-access": {
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
};

/** The picker's access, lowered to a managed ceiling. */
export function resolveMcpAccess(
  requested: AuthMcpClientAccess | null,
  ceiling: AuthMcpApprovalDetails["runtimeModeCeiling"],
  hasCode: boolean,
): AuthMcpClientAccess {
  const access = requested ?? (hasCode ? "auto" : "read-only");
  return access !== "read-only" &&
    ceiling !== undefined &&
    isRuntimeModeAbove(access, ceiling.maxRuntimeMode)
    ? ceiling.maxRuntimeMode
    : access;
}

/** What Approve sends: a typed code is always checked as a code. Null: nothing to send. */
export function resolveApprovalDecision(input: {
  readonly code: string;
  readonly access: AuthMcpClientAccess;
  readonly details: AuthMcpApprovalDetails;
}): Exclude<AuthMcpApprovalDecision, { readonly _tag: "deny" }> | null {
  const code = input.code.trim();
  if (code.length > 0) {
    return {
      _tag: "pairing-code",
      access: parseMcpApprovalCode(code)?.access ?? input.access,
      code,
    };
  }
  const { csrfToken, oneClickAccess } = input.details;
  return csrfToken !== undefined && (oneClickAccess ?? []).includes(input.access)
    ? { _tag: "browser-session", access: input.access, csrfToken }
    : null;
}

/** Only https, or http on this computer, can carry a sign-in to an agent. */
export function agentRedirectUrl(url: string): string | null {
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  return parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
    ? parsed.toString()
    : null;
}

const redirectsToThisComputer = (redirectHost: string) =>
  isLoopbackHost(URL.parse(`http://${redirectHost}`)?.hostname ?? "");

const Loaded = Schema.Union([
  Schema.TaggedStruct("Loading", {}),
  Schema.TaggedStruct("Invalid", { message: Schema.String }),
  Schema.TaggedStruct("Ready", { details: AuthMcpApprovalDetails }),
]);

export const ConnectAgentModel = Schema.Struct({
  query: Schema.Record(Schema.String, Schema.String),
  loaded: Loaded,
  requestedAccess: Schema.NullOr(AuthMcpClientAccess),
  code: Schema.String,
  armed: Schema.Boolean,
  pending: Schema.NullOr(Schema.Literals(["approve", "deny"])),
  error: Schema.NullOr(Schema.String),
});
export type ConnectAgentModel = typeof ConnectAgentModel.Type;

export const ConnectAgentMessage = UiSchema.TaggedEnum({
  SucceededLoadApproval: {
    query: Schema.Record(Schema.String, Schema.String),
    details: AuthMcpApprovalDetails,
  },
  FailedLoadApproval: { message: Schema.String },
  CompletedArm: {},
  SelectedAccess: { access: AuthMcpClientAccess },
  UpdatedCode: { value: Schema.String },
  SubmittedApproval: {},
  PressedDeny: {},
  FailedDecision: { message: Schema.String },
});
export type ConnectAgentMessage = typeof ConnectAgentMessage.Type;

/** Sends the window to the agent, or says why it will not. */
const follow = (url: string) =>
  Effect.sync(() => {
    const safe = agentRedirectUrl(url);
    if (safe === null) return false;
    globalThis.location?.replace(safe);
    return true;
  });

const answerToMessage = <A>(
  answer: OnboardingApi.McpApprovalAnswer<A>,
  onOk: (value: A) => ConnectAgentMessage | typeof Component.noop,
) =>
  answer.kind === "redirect"
    ? Effect.map(follow(answer.url), (followed) =>
        followed
          ? Component.noop
          : ConnectAgentMessage.FailedLoadApproval({ message: UNSAFE_REDIRECT }),
      )
    : Effect.succeed(
        answer.kind === "error"
          ? ConnectAgentMessage.FailedLoadApproval({ message: answer.message })
          : onOk(answer.value),
      );

class LoadApproval extends Command.Service<LoadApproval>()("auth/LoadMcpApproval", {
  args: {},
  success: Schema.Union([ConnectAgentMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) => () =>
        Effect.gen(function* () {
          const query = yield* Effect.sync(() =>
            Object.fromEntries(new URLSearchParams(globalThis.location?.search ?? "").entries()),
          );
          const answer = yield* api.mcpApproval(query);
          return yield* answerToMessage(answer, (details) =>
            ConnectAgentMessage.SucceededLoadApproval({ query, details }),
          );
        }),
    ),
  );
}

class DecideApproval extends Command.Service<DecideApproval>()("auth/DecideMcpApproval", {
  args: {
    query: Schema.Record(Schema.String, Schema.String),
    decision: Schema.Union([
      Schema.TaggedStruct("deny", {}),
      Schema.TaggedStruct("pairing-code", { access: AuthMcpClientAccess, code: Schema.String }),
      Schema.TaggedStruct("browser-session", {
        access: AuthMcpClientAccess,
        csrfToken: Schema.String,
      }),
    ]),
  },
  success: Schema.Union([ConnectAgentMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) =>
        ({ query, decision }) =>
          Effect.gen(function* () {
            const answer = yield* api.mcpDecision(query, decision as AuthMcpApprovalDecision);
            if (answer.kind === "redirect") {
              const followed = yield* follow(answer.url);
              return followed
                ? Component.noop
                : ConnectAgentMessage.FailedDecision({ message: UNSAFE_REDIRECT });
            }
            return ConnectAgentMessage.FailedDecision({
              message:
                answer.kind === "error" ? answer.message : msg("The sign-in could not continue."),
            });
          }),
    ),
  );
}

/** Keeps Approve off briefly after the page shows, so a click aimed at another window cannot land on it. */
class ArmApprove extends Command.Service<ArmApprove>()("auth/ArmApprove", {
  args: {},
  success: ConnectAgentMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.as(Effect.sleep(ARM_DELAY), ConnectAgentMessage.CompletedArm())),
  );
}

const ceilingReason = (
  details: AuthMcpApprovalDetails,
  access: AuthMcpClientAccess,
  resolve: MFunctionType,
) => {
  const ceiling = details.runtimeModeCeiling;
  return ceiling === undefined ||
    access === "read-only" ||
    !isRuntimeModeAbove(access, ceiling.maxRuntimeMode)
    ? undefined
    : managedRuntimeModeCeilingMessage(ceiling.organization, ceiling.maxRuntimeMode, resolve);
};

export const ConnectAgentView = Html.component({
  name: "ConnectAgentView",
  model: ConnectAgentModel,
  message: ConnectAgentMessage,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) =>
      $.set({
        query: {},
        loaded: { _tag: "Loading" },
        requestedAccess: null,
        code: "",
        armed: false,
        pending: null,
        error: null,
      }).run(LoadApproval.make({})),
    update: {
      SucceededLoadApproval: ($, { query, details }) =>
        $.evolve({ query, loaded: { _tag: "Ready", details } }).run(ArmApprove.make({})),
      FailedLoadApproval: ($, { message }) =>
        $.evolve({ loaded: { _tag: "Invalid", message }, pending: null }),
      CompletedArm: ($) => $.evolve({ armed: true }),
      SelectedAccess: ($, { access }) => $.evolve({ requestedAccess: access }),
      UpdatedCode: ($, { value }) => $.evolve({ code: value }),
      SubmittedApproval: ($) => {
        const loaded = $.model.loaded;
        if (loaded._tag !== "Ready" || !$.model.armed || $.model.pending !== null) return $.model;
        const access = resolveMcpAccess(
          $.model.requestedAccess,
          loaded.details.runtimeModeCeiling,
          $.model.code.trim().length > 0,
        );
        const decision = resolveApprovalDecision({
          code: $.model.code,
          access,
          details: loaded.details,
        });
        if (decision === null) return $.model;
        return $.evolve({ pending: "approve", error: null }).run(
          DecideApproval.make({ query: $.model.query, decision }),
        );
      },
      PressedDeny: ($) =>
        $.evolve({ pending: "deny", error: null }).run(
          DecideApproval.make({ query: $.model.query, decision: { _tag: "deny" } }),
        ),
      FailedDecision: ($, { message }) => $.evolve({ pending: null, error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const context = m(msg("Agent sign-in"));
      const heading = (title: string, description: string) =>
        StandalonePageHeader(h, { context, title, description });
      const loaded = model.loaded;
      if (loaded._tag === "Loading") {
        return StandalonePage(h, [
          heading(
            m(msg("Checking the sign-in request")),
            m(msg("One moment while this environment verifies the agent's request.")),
          ),
          h.div.class("mt-6 text-muted-foreground").children(Spinner(h, { size: 20 })),
        ]);
      }
      if (loaded._tag === "Invalid") {
        return StandalonePage(h, [
          heading(m(msg("This sign-in cannot continue")), m(loaded.message)),
          h.p
            .class("mt-4 text-sm text-muted-foreground")
            .children(m(msg("Close this page and start the sign-in again from your agent."))),
        ]);
      }
      const { details } = loaded;
      const access = resolveMcpAccess(
        model.requestedAccess,
        details.runtimeModeCeiling,
        model.code.trim().length > 0,
      );
      const canApprove =
        model.armed &&
        model.pending === null &&
        resolveApprovalDecision({ code: model.code, access, details }) !== null;
      const codeAccess = parseMcpApprovalCode(model.code)?.access;
      const approveLevel = codeAccess ?? access;
      const toThisComputer = redirectsToThisComputer(details.redirectHost);

      return StandalonePage(h, [
        StandalonePageHeader(h, {
          context,
          title: m(msg("Connect {app}", { app: details.clientName })),
          description: m(
            msg("This agent wants to use the threads in every project on {environmentHost}.", {
              environmentHost: details.environmentHost,
            }),
          ),
        }),
        h.dl.class("mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm").children(
          h.dt
            .class("text-muted-foreground")
            .children(m(msg("App", { $context: "the app requesting access" }))),
          h.dd
            .class("min-w-0 break-words")
            .children(
              m(msg("{clientName} · name set by the app", { clientName: details.clientName })),
            ),
          h.dt.class("text-muted-foreground").children(m(msg("Access goes to"))),
          h.dd.class("min-w-0 font-medium break-words").children(
            toThisComputer
              ? m(
                  msg("{redirectHost} on the computer that opened this page", {
                    redirectHost: details.redirectHost,
                  }),
                )
              : m(
                  msg("{redirectHost} · whoever runs it gets this access", {
                    redirectHost: details.redirectHost,
                  }),
                ),
          ),
        ),
        h.p
          .class("mt-2 text-xs text-muted-foreground")
          .children(m(msg("Only approve a sign-in you just started."))),
        h.form
          .class("mt-6 space-y-5")
          .on("submit", ConnectAgentMessage.SubmittedApproval())
          .children(
            h.div.class("space-y-2").children(
              h.label
                .attr("for", "connect-agent-pairing-code")
                .class("text-sm font-medium")
                .children(m(msg("Sign-in code"))),
              Input(h, {
                value: model.code,
                size: "lg",
                disabled: model.pending !== null,
                onUpdate: (value) => ConnectAgentMessage.UpdatedCode({ value }),
              })
                .attr("id", "connect-agent-pairing-code")
                .attr("type", "text")
                .attr("autocomplete", "one-time-code")
                .attr("autocapitalize", "none")
                .attr("spellcheck", "false")
                .attr("placeholder", m(msg("Paste a code"))),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Get one from Use T3 Code in another app (MCP), Settings → Sharing & access, or {command} on this machine.",
                      { command: "t3 auth pairing create" },
                    ),
                  ),
                ),
            ),
            codeAccess
              ? h.p
                  .class("text-sm")
                  .children(
                    h.span
                      .class("text-muted-foreground")
                      .children(m(msg("Access", { $context: "access level" }))),
                    " ",
                    h.span.class("font-medium").children(m(ACCESS_CONFIG[codeAccess].label)),
                  )
              : h.div.class("space-y-2").children(
                  h.span
                    .attr("id", "connect-agent-access-label")
                    .class("text-sm font-medium")
                    .children(m(msg("What it may do"))),
                  h.div
                    .attr("role", "radiogroup")
                    .attr("aria-labelledby", "connect-agent-access-label")
                    .class("flex flex-col gap-2")
                    .children(
                      AuthMcpClientAccess.literals.map((option) => {
                        const selected = option === access;
                        const disabledReason = ceilingReason(details, option, m);
                        return PlainButton(h, {
                          onPress: ConnectAgentMessage.SelectedAccess({ access: option }),
                          props: { disabled: disabledReason !== undefined },
                        })
                          .key(option)
                          .attr("role", "radio")
                          .attr("aria-checked", selected ? "true" : "false")
                          .class(
                            "flex items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition disabled:opacity-50",
                            selected
                              ? "border-primary bg-primary/10"
                              : "border-border hover:bg-surface-raised/50",
                          )
                          .children(
                            h.span
                              .attr("aria-hidden", "true")
                              .class(
                                "mt-1 size-3 shrink-0 rounded-full border-2",
                                selected
                                  ? "border-primary bg-primary"
                                  : "border-muted-foreground/50",
                              ),
                            h.span
                              .class("min-w-0")
                              .children(
                                h.span
                                  .class("block text-sm font-medium text-foreground")
                                  .children(m(ACCESS_CONFIG[option].label)),
                                h.span
                                  .class("block text-xs text-muted-foreground")
                                  .children(disabledReason ?? m(ACCESS_CONFIG[option].description)),
                              ),
                          );
                      }),
                    ),
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      m(
                        msg(
                          "Beyond read only, it can start, message and stop threads, and none of them can run with more than the mode you pick.",
                        ),
                      ),
                    ),
                ),
            model.error === null
              ? null
              : Alert(h, { variant: "error", size: "sm" }).children(m(model.error)),
            h.div.class("flex flex-wrap gap-2").children(
              Button(h, {
                variant: "default",
                size: "sm",
                type: "submit",
                disabled: !canApprove,
              }).children(
                model.pending === "approve"
                  ? m(msg("Approving…"))
                  : m(msg("Approve {level}", { level: m(ACCESS_CONFIG[approveLevel].label) })),
              ),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: ConnectAgentMessage.PressedDeny(),
                disabled: model.pending !== null,
              }).children(model.pending === "deny" ? m(msg("Denying…")) : m(msg("Deny"))),
            ),
          ),
      ]);
    },
  })
  .pipe(
    Component.provide(LoadApproval.layer),
    Component.provide(DecideApproval.layer),
    Component.provide(ArmApprove.layer),
  );
