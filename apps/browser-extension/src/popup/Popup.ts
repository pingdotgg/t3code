import {
  EnvironmentId,
  ExternalBrowserOriginDecision,
  PreviewTabId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { RpcClientError } from "effect/rpc/RpcClientError";

import {
  LOCAL_NETWORK_SETTING,
  type PopupEnvironment,
  type PopupOriginApproval,
  type PopupRequestError,
  PopupSnapshot,
} from "../shared/PopupRpc.ts";
import { PopupClient } from "./PopupClient.ts";
import { Button, TextInput, Toggle } from "./ui.ts";

// Copy is plain English: the extension has no i18n catalog yet.

export const PopupMessage = UiSchema.TaggedEnum({
  UpdatedLink: { value: Schema.String },
  SubmittedLink: {},
  PressedPairWithTab: {},
  PressedEnabled: { environmentId: EnvironmentId, enabled: Schema.Boolean },
  ToggledLocalNetwork: { environmentId: EnvironmentId, allowed: Schema.Boolean },
  PressedForgetOrigin: { environmentId: EnvironmentId, origin: Schema.String },
  PressedRemove: { environmentId: EnvironmentId },
  PressedDecision: { approvalId: TrimmedNonEmptyString, decision: ExternalBrowserOriginDecision },
  PressedFocusTab: { tabId: PreviewTabId },
  PressedCloseTab: { tabId: PreviewTabId },
  SucceededPair: {},
  FailedRequest: { message: Schema.String },
});
type PopupMessage = typeof PopupMessage.Type;
const Msg = PopupMessage;

const PopupModel = Schema.Struct({
  link: Schema.String,
  error: Schema.NullOr(Schema.String),
});

type RequestError = PopupRequestError | RpcClientError;

/** The worker's own refusal reads as written; a lost port means the browser restarted it. */
const failed = (error: RequestError) =>
  Msg.FailedRequest({
    message:
      error._tag === "PopupRequestError"
        ? error.message
        : "The extension is restarting. Try again in a moment.",
  });

/**
 * Everything the popup draws of the service worker, which sends each change. The entry is
 * empty until the worker answers, which is the popup's "connecting".
 */
export class LiveSnapshot extends Query.StreamService<LiveSnapshot>()("t3/Popup/LiveSnapshot", {
  success: PopupSnapshot,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => () =>
        worker.Snapshot({}).pipe(
          // The worker restarts when the browser reclaims it; the next call wakes it.
          Stream.retry(Schedule.spaced("1 second")),
          Stream.orDie,
        ),
    ),
  );
}

/** A request the popup only hears about when it fails: the next snapshot shows the result. */
const quietly = (request: Effect.Effect<void, RequestError>) =>
  Effect.match(request, { onSuccess: () => Component.noop, onFailure: failed });

const pairing = (request: Effect.Effect<void, RequestError>) =>
  Effect.match(request, { onSuccess: () => Msg.SucceededPair(), onFailure: failed });

const Reply = Schema.Union([PopupMessage, Component.Noop]);

export class PairFromLink extends Command.Service<PairFromLink>()("t3/Popup/PairFromLink", {
  args: { link: Schema.String },
  success: PopupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => pairing(worker.PairFromLink(args)),
    ),
  );
}

export class PairFromActiveTab extends Command.Service<PairFromActiveTab>()(
  "t3/Popup/PairFromActiveTab",
  { args: {}, success: PopupMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => () => pairing(worker.PairFromActiveTab({})),
    ),
  );
}

export class SetEnvironmentEnabled extends Command.Service<SetEnvironmentEnabled>()(
  "t3/Popup/SetEnvironmentEnabled",
  { args: { environmentId: EnvironmentId, enabled: Schema.Boolean }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.SetEnvironmentEnabled(args)),
    ),
  );
}

export class SetLocalNetwork extends Command.Service<SetLocalNetwork>()(
  "t3/Popup/SetLocalNetwork",
  { args: { environmentId: EnvironmentId, allowed: Schema.Boolean }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.SetLocalNetwork(args)),
    ),
  );
}

export class ForgetAllowedOrigin extends Command.Service<ForgetAllowedOrigin>()(
  "t3/Popup/ForgetAllowedOrigin",
  { args: { environmentId: EnvironmentId, origin: Schema.String }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.ForgetAllowedOrigin(args)),
    ),
  );
}

export class RemoveEnvironment extends Command.Service<RemoveEnvironment>()(
  "t3/Popup/RemoveEnvironment",
  { args: { environmentId: EnvironmentId }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.RemoveEnvironment(args)),
    ),
  );
}

export class DecideOrigin extends Command.Service<DecideOrigin>()("t3/Popup/DecideOrigin", {
  args: { approvalId: TrimmedNonEmptyString, decision: ExternalBrowserOriginDecision },
  success: Reply,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.DecideOrigin(args)),
    ),
  );
}

export class FocusAgentTab extends Command.Service<FocusAgentTab>()("t3/Popup/FocusAgentTab", {
  args: { tabId: PreviewTabId },
  success: Reply,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.FocusAgentTab(args)),
    ),
  );
}

export class CloseAgentTab extends Command.Service<CloseAgentTab>()("t3/Popup/CloseAgentTab", {
  args: { tabId: PreviewTabId },
  success: Reply,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient),
      (worker) => (args) => quietly(worker.CloseAgentTab(args)),
    ),
  );
}

const CONNECTION_LABEL = {
  connecting: "Connecting…",
  connected: "Connected",
  offline: "Offline",
  revoked: "Access revoked. Pair again.",
  unsupported: "Not available: this browser cannot keep agents off your local network.",
} as const;

const tabName = (tab: PopupEnvironment["tabs"][number]) => tab.title || tab.url || "New tab";

const approvalView = (h: Html.H<PopupMessage>, approval: PopupOriginApproval) => {
  const decide = (decision: ExternalBrowserOriginDecision) =>
    Msg.PressedDecision({ approvalId: approval.approvalId, decision });
  return h.li
    .key(approval.approvalId)
    .class("approval")
    .children(
      h.p.class("approval-question").children("The agent wants to open a new site"),
      h.p.class("approval-origin").children(approval.origin),
      h.div
        .class("actions")
        .children(
          Button(h, { variant: "primary", onPress: decide("allow-thread") }).children("Allow"),
          Button(h, { onPress: decide("allow-always") }).children("Always allow"),
          Button(h, { variant: "danger", onPress: decide("deny") }).children("Deny"),
        ),
    );
};

const tabView = (h: Html.H<PopupMessage>, tab: PopupEnvironment["tabs"][number]) => {
  const name = tabName(tab);
  return h.li
    .key(tab.tabId)
    .class("tab")
    .children(
      h.div
        .class("tab-text")
        .children(
          h.span.class("tab-title").children(name),
          tab.url === null || tab.url === name ? null : h.span.class("tab-url").children(tab.url),
        ),
      h.div.class("actions").children(
        Button(h, { onPress: Msg.PressedFocusTab({ tabId: tab.tabId }) })
          .attr("aria-label", `Show ${name}`)
          .children("Show"),
        Button(h, { onPress: Msg.PressedCloseTab({ tabId: tab.tabId }) })
          .attr("aria-label", `Close ${name}`)
          .children("Close"),
      ),
    );
};

const environmentView = (h: Html.H<PopupMessage>, environment: PopupEnvironment) => {
  const { environmentId, enabled } = environment;
  const status = enabled ? environment.connection : "paused";
  return h.section
    .key(environmentId)
    .class("environment")
    .attr("aria-label", environment.label)
    .children(
      h.header.class("environment-header").children(
        h.div
          .class("environment-text")
          .children(
            h.h2.class("environment-label").children(environment.label),
            h.span
              .class("status", `status-${status}`)
              .children(enabled ? CONNECTION_LABEL[environment.connection] : "Paused"),
          ),
        h.div.class("actions").children(
          Button(h, { onPress: Msg.PressedEnabled({ environmentId, enabled: !enabled }) })
            .attr("aria-label", `${enabled ? "Pause" : "Resume"} ${environment.label}`)
            .children(enabled ? "Pause" : "Resume"),
          Button(h, { variant: "danger", onPress: Msg.PressedRemove({ environmentId }) })
            .attr("aria-label", `Remove ${environment.label}`)
            .children("Remove"),
        ),
      ),
      Toggle(h, {
        checked: environment.localNetwork,
        onToggle: (allowed) => Msg.ToggledLocalNetwork({ environmentId, allowed }),
      }).children(LOCAL_NETWORK_SETTING),
      environment.pendingApprovals.length === 0
        ? null
        : h.ul
            .class("list")
            .attr("aria-label", "Sites waiting for your answer")
            .children(environment.pendingApprovals.map((approval) => approvalView(h, approval))),
      environment.tabs.length === 0
        ? null
        : h.ul
            .class("list")
            .attr("aria-label", "Agent tabs")
            .children(environment.tabs.map((tab) => tabView(h, tab))),
      environment.allowedOrigins.length === 0
        ? null
        : h.ul
            .class("list")
            .attr("aria-label", "Sites always allowed")
            .children(
              h.li.class("list-title").children("Always allowed"),
              environment.allowedOrigins.map((origin) =>
                h.li
                  .key(origin)
                  .class("tab")
                  .children(
                    h.span.class("tab-title").children(origin),
                    Button(h, { onPress: Msg.PressedForgetOrigin({ environmentId, origin }) })
                      .attr("aria-label", `Stop always allowing ${origin}`)
                      .children("Remove"),
                  ),
              ),
            ),
    );
};

export const Popup = Html.component({
  name: "Popup",
  model: PopupModel,
  message: PopupMessage,
  restore: false,
  queries: { snapshot: { query: LiveSnapshot, args: () => ({}) } },
})
  .make({
    init: () => ({ link: "", error: null }),
    update: {
      UpdatedLink: ($, { value }) => $.evolve({ link: value, error: null }),
      SubmittedLink: ($) => {
        const link = $.model.link.trim();
        return link === ""
          ? $.evolve({ error: "Paste a pairing link from T3 Code settings." })
          : $.evolve({ error: null }).run(PairFromLink.make({ link }));
      },
      PressedPairWithTab: ($) => $.evolve({ error: null }).run(PairFromActiveTab.make()),
      PressedEnabled: ($, args) => $.run(SetEnvironmentEnabled.make(args)),
      ToggledLocalNetwork: ($, args) => $.run(SetLocalNetwork.make(args)),
      PressedForgetOrigin: ($, args) => $.run(ForgetAllowedOrigin.make(args)),
      PressedRemove: ($, args) => $.run(RemoveEnvironment.make(args)),
      PressedDecision: ($, args) => $.run(DecideOrigin.make(args)),
      PressedFocusTab: ($, args) => $.run(FocusAgentTab.make(args)),
      PressedCloseTab: ($, args) => $.run(CloseAgentTab.make(args)),
      SucceededPair: ($) => $.evolve({ link: "", error: null }),
      FailedRequest: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const pairingNow = h.isRunning(PairFromLink) || h.isRunning(PairFromActiveTab);
      const snapshot = Option.getOrNull(AsyncResult.value(h.queries.snapshot));
      const environments = snapshot?.environments ?? [];
      return h.main.class("popup").children(
        h.h1.class("title").children("T3 Code"),
        snapshot === null
          ? h.p.class("empty").attr("role", "status").children("Connecting to the extension…")
          : null,
        snapshot !== null && environments.length === 0
          ? h.p
              .class("empty")
              .children(
                "No environment is paired yet. Open T3 Code in this browser and pair it here, or paste a pairing link from its settings.",
              )
          : null,
        environments.map((environment) => environmentView(h, environment)),
        h.form
          .class("pair")
          .on("submit", Msg.SubmittedLink(), { preventDefault: true })
          .children(
            h.div.class("pair-row").children(
              TextInput(h, {
                value: model.link,
                disabled: pairingNow,
                onUpdate: (value) => Msg.UpdatedLink({ value }),
              })
                .attr("aria-label", "Pairing link")
                .attr("placeholder", "Paste a pairing link")
                .attr("autocomplete", "off")
                .attr("spellcheck", "false"),
              Button(h, { variant: "primary", type: "submit", disabled: pairingNow }).children(
                "Pair",
              ),
            ),
            Button(h, { onPress: Msg.PressedPairWithTab(), disabled: pairingNow }).children(
              "Pair with the T3 Code tab that is open",
            ),
          ),
        model.error === null
          ? null
          : h.p.class("error").attr("role", "alert").children(model.error),
      );
    },
  })
  .pipe(
    Component.provide(LiveSnapshot.layer),
    Component.provide(PairFromLink.layer),
    Component.provide(PairFromActiveTab.layer),
    Component.provide(SetEnvironmentEnabled.layer),
    Component.provide(SetLocalNetwork.layer),
    Component.provide(ForgetAllowedOrigin.layer),
    Component.provide(RemoveEnvironment.layer),
    Component.provide(DecideOrigin.layer),
    Component.provide(FocusAgentTab.layer),
    Component.provide(CloseAgentTab.layer),
  );
