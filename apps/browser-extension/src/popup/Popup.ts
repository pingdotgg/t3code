import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExternalBrowserOriginDecision } from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type * as RpcClientError from "effect/rpc/RpcClientError";

import {
  LOCAL_NETWORK_SETTING,
  type PopupEnvironment,
  type PopupOriginApproval,
  type PopupRequestError,
  PopupSnapshot,
} from "../shared/PopupRpc.ts";
import * as PopupClient from "./PopupClient.ts";
import { Button, Icon, IconButton, TextInput, Toggle } from "./ui.ts";

// Copy is plain English: the extension has no i18n catalog yet.

export const PopupMessage = UiSchema.TaggedEnum({
  PressedAgree: {},
  UpdatedLink: { value: Schema.String },
  SubmittedLink: {},
  PressedPairWithTab: {},
  PressedAcceptOffer: { origin: Schema.String },
  PressedDismissOffer: { origin: Schema.String },
  PressedEnabled: { environmentId: EnvironmentId, enabled: Schema.Boolean },
  ToggledLocalNetwork: { environmentId: EnvironmentId, allowed: Schema.Boolean },
  PressedForgetOrigin: { environmentId: EnvironmentId, origin: Schema.String },
  PressedRemove: { environmentId: EnvironmentId },
  UpdatedBrowserName: { value: Schema.String },
  SubmittedBrowserName: {},
  PressedDecision: { approvalId: TrimmedNonEmptyString, decision: ExternalBrowserOriginDecision },
  PressedFocusTab: { tabId: PreviewTabId },
  PressedCloseTab: { tabId: PreviewTabId },
  PressedTakeBackTab: { tabId: PreviewTabId },
  PressedHandOver: { environmentId: EnvironmentId },
  SucceededPair: {},
  SavedBrowserName: { name: Schema.String },
  FailedRequest: { message: Schema.String },
});
type PopupMessage = typeof PopupMessage.Type;
const Msg = PopupMessage;

const PopupModel = Schema.Struct({
  link: Schema.String,
  /** The name being typed; null shows the saved one. */
  browserName: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

type RequestError = PopupRequestError | RpcClientError.RpcClientError;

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
      Effect.service(PopupClient.PopupClient),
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

export class Agree extends Command.Service<Agree>()("t3/Popup/Agree", {
  args: {},
  success: Reply,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => () => quietly(worker.Agree({})),
    ),
  );
}

export class PairFromLink extends Command.Service<PairFromLink>()("t3/Popup/PairFromLink", {
  args: { link: Schema.String },
  success: PopupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
      (worker) => () => pairing(worker.PairFromActiveTab({})),
    ),
  );
}

export class AcceptPairingOffer extends Command.Service<AcceptPairingOffer>()(
  "t3/Popup/AcceptPairingOffer",
  { args: { origin: Schema.String }, success: PopupMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => pairing(worker.AcceptPairingOffer(args)),
    ),
  );
}

export class DismissPairingOffer extends Command.Service<DismissPairingOffer>()(
  "t3/Popup/DismissPairingOffer",
  { args: { origin: Schema.String }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => quietly(worker.DismissPairingOffer(args)),
    ),
  );
}

export class SetEnvironmentEnabled extends Command.Service<SetEnvironmentEnabled>()(
  "t3/Popup/SetEnvironmentEnabled",
  { args: { environmentId: EnvironmentId, enabled: Schema.Boolean }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => quietly(worker.RemoveEnvironment(args)),
    ),
  );
}

export class SetBrowserName extends Command.Service<SetBrowserName>()("t3/Popup/SetBrowserName", {
  args: { name: Schema.String },
  success: PopupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) =>
        Effect.match(worker.SetBrowserName(args), {
          onSuccess: () => Msg.SavedBrowserName(args),
          onFailure: failed,
        }),
    ),
  );
}

export class DecideOrigin extends Command.Service<DecideOrigin>()("t3/Popup/DecideOrigin", {
  args: { approvalId: TrimmedNonEmptyString, decision: ExternalBrowserOriginDecision },
  success: Reply,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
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
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => quietly(worker.CloseAgentTab(args)),
    ),
  );
}

export class TakeBackAgentTab extends Command.Service<TakeBackAgentTab>()(
  "t3/Popup/TakeBackAgentTab",
  { args: { tabId: PreviewTabId }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => quietly(worker.TakeBackAgentTab(args)),
    ),
  );
}

export class HandOverActiveTab extends Command.Service<HandOverActiveTab>()(
  "t3/Popup/HandOverActiveTab",
  { args: { environmentId: EnvironmentId }, success: Reply },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(PopupClient.PopupClient),
      (worker) => (args) => quietly(worker.HandOverActiveTab(args)),
    ),
  );
}

const CONNECTION_LABEL = {
  connecting: "Connecting…",
  connected: "Connected",
  offline: "Offline",
  revoked: "Access revoked. Pair again.",
  unsupported: "Not available: this browser cannot keep agents off your local network.",
  extensionOutdated: "Update the T3 Code extension to use it here.",
  environmentOutdated: "This T3 Code is older than the extension. Update it to use this browser.",
} as const;

type PopupTab = PopupEnvironment["tabs"][number];

/** The host a URL names, or the URL itself when it has none, as `about:blank` does. */
const siteOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

const tabName = (tab: PopupTab) => tab.title || tab.url || "New tab";

/** A page icon the popup can load: the browser also reports `chrome://` ones it cannot. */
const loadableIcon = (favicon: string | undefined) =>
  favicon !== undefined && /^(https?:|data:image\/)/.test(favicon) ? favicon : null;

const requestView = (
  h: Html.H<PopupMessage>,
  approval: PopupOriginApproval,
  environmentLabel: string | null,
) => {
  const decide = (decision: ExternalBrowserOriginDecision) =>
    Msg.PressedDecision({ approvalId: approval.approvalId, decision });
  return h.li
    .key(approval.approvalId)
    .class("request")
    .children(
      h.div
        .class("request-head")
        .children(
          Icon(h, "site"),
          h.div.children(
            h.p.class("request-origin").children(approval.origin),
            h.p
              .class("request-question")
              .children(
                environmentLabel === null
                  ? "An agent wants to open this site."
                  : `An agent on ${environmentLabel} wants to open this site.`,
              ),
          ),
        ),
      h.div
        .class("actions")
        .children(
          Button(h, { variant: "primary", onPress: decide("allow-thread") }).children("Allow"),
          Button(h, { onPress: decide("allow-always") }).children("Always allow"),
          Button(h, { variant: "ghost", onPress: decide("deny") }).children("Deny"),
        ),
    );
};

const offerView = (h: Html.H<PopupMessage>, origin: string, pairingNow: boolean) =>
  h.li
    .key(origin)
    .class("request")
    .children(
      h.div
        .class("request-head")
        .children(
          Icon(h, "site"),
          h.div.children(
            h.p.class("request-origin").children(origin),
            h.p
              .class("request-question")
              .children("T3 Code here wants agents to use this browser. Pair only if it is yours."),
          ),
        ),
      h.div.class("actions").children(
        Button(h, {
          variant: "primary",
          onPress: Msg.PressedAcceptOffer({ origin }),
          disabled: pairingNow,
        }).children("Pair"),
        Button(h, { variant: "ghost", onPress: Msg.PressedDismissOffer({ origin }) }).children(
          "Not now",
        ),
      ),
    );

const tabState = (tab: PopupTab) => {
  if (tab.controller === "you") return "Waiting for you";
  if (tab.handedOver) return tab.threadId === null ? "Waiting for an agent" : "Your tab";
  return null;
};

const tabView = (h: Html.H<PopupMessage>, tab: PopupTab) => {
  const name = tabName(tab);
  const state = tabState(tab);
  const icon = loadableIcon(tab.favicon);
  return h.li
    .key(tab.tabId)
    .class("tab")
    .children(
      Button(h, { onPress: Msg.PressedFocusTab({ tabId: tab.tabId }) })
        .attr("class", "tab-main")
        .attr("aria-label", `Show ${name}`)
        .children(
          h.span
            .class("tab-meta")
            .children(
              icon === null
                ? Icon(h, "site")
                : h.img.class("favicon").attr("src", icon).attr("alt", ""),
              h.span.class("tab-site").children(tab.url === null ? "New tab" : siteOf(tab.url)),
              state === null
                ? null
                : h.span
                    .class("tab-state", tab.controller === "you" && "tab-state-you")
                    .children(state),
            ),
          h.span.class("tab-title").children(name),
          tab.controller === "you" && tab.handoffReason !== undefined
            ? h.span.class("tab-reason").children(tab.handoffReason)
            : null,
        ),
      h.div.class("actions", "tab-actions").children(
        IconButton(h, {
          icon: "take-back",
          label: `Take back ${name}`,
          onPress: Msg.PressedTakeBackTab({ tabId: tab.tabId }),
        }),
        // A tab the user handed over is theirs to close; the agent's hold on it is taken back.
        tab.handedOver
          ? null
          : IconButton(h, {
              icon: "close",
              label: `Close ${name}`,
              onPress: Msg.PressedCloseTab({ tabId: tab.tabId }),
            }),
      ),
    );
};

const environmentView = (h: Html.H<PopupMessage>, environment: PopupEnvironment) => {
  const { environmentId, enabled, label } = environment;
  const status = enabled ? environment.connection : "paused";
  return h.section
    .key(environmentId)
    .class("environment", !enabled && "environment-paused")
    .attr("aria-label", label)
    .children(
      h.header.class("group").children(
        h.h2.class("environment-label").children(label),
        h.span
          .class("status", `status-${status}`)
          .children(enabled ? CONNECTION_LABEL[environment.connection] : "Paused"),
        h.div.class("actions").children(
          IconButton(h, {
            icon: enabled ? "pause" : "resume",
            label: `${enabled ? "Pause" : "Resume"} ${label}`,
            onPress: Msg.PressedEnabled({ environmentId, enabled: !enabled }),
          }),
          IconButton(h, {
            icon: "remove",
            label: `Remove ${label}`,
            danger: true,
            onPress: Msg.PressedRemove({ environmentId }),
          }),
        ),
      ),
      environment.tabs.length === 0
        ? null
        : h.ul
            .attr("aria-label", "Agent tabs")
            .children(environment.tabs.map((tab) => tabView(h, tab))),
      environment.canHandOver
        ? Button(h, { onPress: Msg.PressedHandOver({ environmentId }) })
            .attr("class", "add-row")
            .attr("aria-label", `Hand this tab to an agent of ${label}`)
            .children(Icon(h, "add"), "Hand this tab to an agent")
        : null,
      Toggle(h, {
        checked: environment.localNetwork,
        onToggle: (allowed) => Msg.ToggledLocalNetwork({ environmentId, allowed }),
      }).children(
        h.span
          .class("setting-text")
          .children(
            h.span.children("Local network"),
            h.span.class("setting-description").children(LOCAL_NETWORK_SETTING),
          ),
      ),
      environment.allowedOrigins.length === 0
        ? null
        : h.details.class("allowed").children(
            h.summary.children(
              "Sites always allowed",
              h.span.class("count").children(String(environment.allowedOrigins.length)),
            ),
            h.ul.attr("aria-label", "Sites always allowed").children(
              environment.allowedOrigins.map((origin) =>
                h.li
                  .key(origin)
                  .class("site")
                  .children(
                    h.span.class("site-origin").children(origin),
                    IconButton(h, {
                      icon: "close",
                      label: `Stop always allowing ${origin}`,
                      onPress: Msg.PressedForgetOrigin({ environmentId, origin }),
                    }),
                  ),
              ),
            ),
          ),
    );
};

const pairForm = (h: Html.H<PopupMessage>, link: string, pairingNow: boolean) =>
  h.form
    .class("pair-form")
    .on("submit", Msg.SubmittedLink(), { preventDefault: true })
    .children(
      Button(h, {
        variant: "primary",
        wide: true,
        onPress: Msg.PressedPairWithTab(),
        disabled: pairingNow,
      }).children("Pair with the T3 Code tab that is open"),
      h.span.class("or").children("or paste a pairing link"),
      h.div.class("pair-row").children(
        TextInput(h, {
          value: link,
          disabled: pairingNow,
          onUpdate: (value) => Msg.UpdatedLink({ value }),
        })
          .attr("aria-label", "Pairing link")
          .attr("placeholder", "Pairing link")
          .attr("autocomplete", "off")
          .attr("spellcheck", "false"),
        Button(h, { type: "submit", disabled: pairingNow }).children("Pair"),
      ),
    );

const browserNameForm = (h: Html.H<PopupMessage>, name: string) =>
  h.details.class("pair", "allowed").children(
    h.summary.children("Name this browser"),
    h.form
      .class("pair-form")
      .on("submit", Msg.SubmittedBrowserName(), { preventDefault: true })
      .children(
        h.span
          .class("or")
          .children("Agents find this browser by its name. Leave it empty for T3 Code to name it."),
        h.div.class("pair-row").children(
          TextInput(h, {
            value: name,
            onUpdate: (value) => Msg.UpdatedBrowserName({ value }),
          })
            .attr("aria-label", "Browser name")
            .attr("placeholder", "Named by T3 Code")
            .attr("maxlength", "64")
            .attr("autocomplete", "off")
            .attr("spellcheck", "false"),
          Button(h, { type: "submit" }).children("Save"),
        ),
      ),
  );

const logoView = (h: Html.H<PopupMessage>) =>
  h.img.class("logo").attr("src", "icons/128.png").attr("alt", "");

/** The Chrome Web Store wants this said here, and agreed to, before the extension does anything. */
const consentView = (h: Html.H<PopupMessage>, busy: boolean) =>
  h.div.class("consent").children(
    h.div
      .class("welcome")
      .children(
        logoView(h),
        h.h1.class("welcome-title").children("Let T3 Code agents use this browser?"),
        h.p
          .class("welcome-body")
          .children("They get tabs of their own here, where you are already signed in."),
      ),
    h.ul
      .class("consent-points")
      .children(
        h.li.children(
          h.strong.children("In their tabs, agents see what you would. "),
          "That includes personal and account information. They can also click, type and run scripts there.",
        ),
        h.li.children(
          h.strong.children("What they see goes to the T3 Code you pair, "),
          "and from there to the AI provider it uses. The extension sends nothing to T3 Tools.",
        ),
        h.li.children(
          h.strong.children("Your other tabs stay private. "),
          "The extension looks at pages you open only to spot T3 Code, and that check stays in this browser.",
        ),
        h.li.children(
          h.strong.children("You stay in control. "),
          "Take back a tab or remove T3 Code here at any time.",
        ),
      ),
    Button(h, {
      variant: "primary",
      wide: true,
      disabled: busy,
      onPress: Msg.PressedAgree(),
    }).children("Agree and continue"),
    h.p
      .class("consent-note")
      .children(
        "Nothing happens until you agree. ",
        h.a
          .attr("href", "https://t3.codes/privacy-policy")
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .children("Privacy policy"),
      ),
  );

export const Popup = Html.component({
  name: "Popup",
  model: PopupModel,
  message: PopupMessage,
  restore: false,
  queries: { snapshot: { query: LiveSnapshot, args: () => ({}) } },
})
  .make({
    init: () => ({ link: "", browserName: null, error: null }),
    update: {
      PressedAgree: ($) => $.evolve({ error: null }).run(Agree.make()),
      UpdatedLink: ($, { value }) => $.evolve({ link: value, error: null }),
      SubmittedLink: ($) => {
        const link = $.model.link.trim();
        return link === ""
          ? $.evolve({ error: "Paste a pairing link from T3 Code settings." })
          : $.evolve({ error: null }).run(PairFromLink.make({ link }));
      },
      PressedPairWithTab: ($) => $.evolve({ error: null }).run(PairFromActiveTab.make()),
      PressedAcceptOffer: ($, args) => $.evolve({ error: null }).run(AcceptPairingOffer.make(args)),
      PressedDismissOffer: ($, args) => $.run(DismissPairingOffer.make(args)),
      PressedEnabled: ($, args) => $.run(SetEnvironmentEnabled.make(args)),
      ToggledLocalNetwork: ($, args) => $.run(SetLocalNetwork.make(args)),
      PressedForgetOrigin: ($, args) => $.run(ForgetAllowedOrigin.make(args)),
      PressedRemove: ($, args) => $.run(RemoveEnvironment.make(args)),
      UpdatedBrowserName: ($, { value }) => $.evolve({ browserName: value }),
      SubmittedBrowserName: ($) =>
        $.model.browserName === null
          ? $
          : $.evolve({ error: null }).run(
              SetBrowserName.make({ name: $.model.browserName.trim() }),
            ),
      // What was typed since stays.
      SavedBrowserName: ($, { name }) =>
        $.model.browserName?.trim() === name ? $.evolve({ browserName: null }) : $,
      PressedDecision: ($, args) => $.run(DecideOrigin.make(args)),
      PressedFocusTab: ($, args) => $.run(FocusAgentTab.make(args)),
      PressedCloseTab: ($, args) => $.run(CloseAgentTab.make(args)),
      PressedTakeBackTab: ($, args) => $.run(TakeBackAgentTab.make(args)),
      PressedHandOver: ($, args) => $.evolve({ error: null }).run(HandOverActiveTab.make(args)),
      SucceededPair: ($) => $.evolve({ link: "", error: null }),
      FailedRequest: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const pairingNow =
        h.isRunning(PairFromLink) ||
        h.isRunning(PairFromActiveTab) ||
        h.isRunning(AcceptPairingOffer);
      const snapshot = Option.getOrNull(AsyncResult.value(h.queries.snapshot));
      const environments = snapshot?.environments ?? [];
      const requests = environments.flatMap((environment) =>
        environment.pendingApprovals.map((approval) =>
          requestView(h, approval, environments.length > 1 ? environment.label : null),
        ),
      );
      const logo = logoView(h);
      const error =
        model.error === null
          ? null
          : h.p.class("error").attr("role", "alert").children(model.error);
      if (snapshot?.asksConsent === true) {
        return h.main.class("popup").children(consentView(h, h.isRunning(Agree)), error);
      }
      return h.main.class("popup").children(
        snapshot !== null && environments.length === 0
          ? null
          : h.header.class("masthead").children(logo, h.h1.class("title").children("T3 Code")),
        snapshot === null
          ? h.p.class("notice").attr("role", "status").children("Connecting to the extension…")
          : null,
        snapshot === null || snapshot.pairingOffers.length === 0
          ? null
          : h.ul
              .class("requests")
              .attr("aria-label", "T3 Code asking to pair")
              .children(
                snapshot.pairingOffers.map(({ origin }) => offerView(h, origin, pairingNow)),
              ),
        requests.length === 0
          ? null
          : h.ul
              .class("requests")
              .attr("aria-label", "Sites waiting for your answer")
              .children(requests),
        environments.map((environment) => environmentView(h, environment)),
        environments.length === 0
          ? null
          : browserNameForm(h, model.browserName ?? snapshot?.browserName ?? ""),
        snapshot === null
          ? null
          : environments.length === 0
            ? h.div.children(
                h.div
                  .class("welcome")
                  .children(
                    logoView(h),
                    h.h1.class("welcome-title").children("Let T3 Code agents use this browser"),
                    h.p
                      .class("welcome-body")
                      .children(
                        "Agents get tabs of their own here, and you can take any of them back.",
                      ),
                  ),
                pairForm(h, model.link, pairingNow),
              )
            : h.details
                .class("pair", "allowed")
                .children(
                  h.summary.children("Pair another environment"),
                  pairForm(h, model.link, pairingNow),
                ),
        error,
      );
    },
  })
  .pipe(
    Component.provide(LiveSnapshot.layer),
    Component.provide(Agree.layer),
    Component.provide(PairFromLink.layer),
    Component.provide(PairFromActiveTab.layer),
    Component.provide(AcceptPairingOffer.layer),
    Component.provide(DismissPairingOffer.layer),
    Component.provide(SetEnvironmentEnabled.layer),
    Component.provide(SetLocalNetwork.layer),
    Component.provide(ForgetAllowedOrigin.layer),
    Component.provide(RemoveEnvironment.layer),
    Component.provide(SetBrowserName.layer),
    Component.provide(DecideOrigin.layer),
    Component.provide(FocusAgentTab.layer),
    Component.provide(CloseAgentTab.layer),
    Component.provide(TakeBackAgentTab.layer),
    Component.provide(HandOverActiveTab.layer),
  );
