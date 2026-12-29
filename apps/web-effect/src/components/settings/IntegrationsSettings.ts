import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { resolveMarkedText, MarkedText } from "@t3tools/client-runtime/errors";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentCloudLinkStateResult,
  EnvironmentConnectReachability,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg } from "gt-i18n";
import { Check, Copy, Eye, type IconNode, Lock, PenLine, ShieldCheck, ShieldOff } from "lucide";
import type { M } from "gt-i18n";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import {
  isManagedTunnelActive,
  resolveT3ConnectTurnOn,
} from "@t3tools/client-runtime/t3-connect-state";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  AGENTS_MCP_APPS,
  mcpHandoffAction,
  OTHER_MCP_APP_STEPS,
  type AgentsMcpApp,
} from "./AgentsMcpApps.ts";
import { AgentsMcpCode } from "../../domain/settings/AgentsModel.ts";
import { AGENTS_ACCESS_LEVELS, accessLevelLabel } from "./AgentsScopes.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import {
  Button,
  CopyButton,
  Dialog,
  LinkButton,
  LucideIcon,
  RadioGroup,
  Spinner,
  Toast,
} from "../../ui/index.ts";
import {
  GetConnectAccess,
  OpenCloudSignInDetached,
  RunReachabilityCheck,
  TurnOnT3Connect,
  WatchCloudLinkState,
  primaryEnvironmentSubscription,
} from "../auth/connectGate.ts";
import { afterFailedCheck, resolveMcpGate, type McpGate } from "../auth/mcpGate.ts";
import { cloudAuthSubscription, type CloudLinkAccess } from "../cloud/t3ConnectCommands.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsClipboardError } from "../../services/settings/AgentsDevicesApi.ts";

// apps/web's UseInAnotherAppDialog ("Use T3 Code in another app (MCP)"), opened from Sharing &
// access. Cloud apps need the environment's public T3 Connect address, so a build without T3
// Connect stops at the gate, as apps/web's does.

const OTHER_APP = "other";
const STEPS = [
  msg({ context: "wizard step: choose the app" })`App`,
  msg({ context: "wizard step: choose the access level" })`Access`,
  msg({ context: "wizard step: connect the app" })`Connect`,
] as const;

export const UseInAnotherAppDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

class MintMcpCode extends Command.Service<MintMcpCode>()(
  "settings/IntegrationsSettings/MintMcpCode",
  {
    args: { access: AuthMcpClientAccess },
    /** The code, and when it arrived on Effect's clock, which its countdown starts from. */
    success: Schema.Struct({ code: AgentsMcpCode, nowMs: Schema.Number }),
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ access }) =>
        Effect.zipWith(api.mintMcpCode(access), Clock.currentTimeMillis, (code, nowMs) => ({
          code,
          nowMs,
        }));
    }),
  );
}

class CopyAgentsText extends Command.Service<CopyAgentsText>()(
  "settings/IntegrationsSettings/CopyAgentsText",
  {
    args: { text: Schema.String, label: Schema.String },
    success: Schema.Void,
    error: AgentsClipboardError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text }) => api.copyText(text);
    }),
  );
}

const UseInAnotherAppMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  PickedApp: { appId: Schema.String },
  PressedStep: { step: Schema.Number },
  PressedNext: {},
  PressedBack: {},
  ToggledOtherWay: {},
  ChangedAccess: { access: AuthMcpClientAccess },
  PressedGetCode: {},
  CompletedMintCode: {
    code: Schema.NullOr(AgentsMcpCode),
    nowMs: Schema.NullOr(Schema.Number),
    error: Schema.NullOr(Schema.String),
  },
  PressedCopy: { text: Schema.String, label: Schema.String },
  CompletedCopy: { label: Schema.String, error: Schema.NullOr(Schema.String) },
  Ticked: { nowMs: Schema.Number },
  ReceivedPrimaryEnvironment: { environmentId: EnvironmentId },
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  ReceivedApprovalCodes: { approvalCodes: Schema.Boolean },
  RequestedAutoCheck: { prior: Schema.NullOr(EnvironmentCloudLinkStateResult) },
  PressedCheckAgain: { prior: Schema.NullOr(EnvironmentCloudLinkStateResult) },
  CompletedCheck: {
    reachability: Schema.NullOr(EnvironmentConnectReachability),
    latest: Schema.NullOr(EnvironmentCloudLinkStateResult),
  },
  PressedTurnOn: { publish: Schema.Boolean },
  CompletedTurnOn: { outcome: T3Connect.CloudLinkOutcome },
  TimedOutConnecting: {},
  OpenedTunnel: {},
  LostTunnel: {},
  PressedSignIn: {},
  OpenedSignIn: {},
  PressedManageTunnels: {},
});
type Msg = typeof UseInAnotherAppMessage.Type;
type H = Html.H<Msg>;

const UseInAnotherAppModel = Schema.Struct({
  step: Schema.Number,
  appId: Schema.NullOr(Schema.String),
  otherWay: Schema.Boolean,
  access: AuthMcpClientAccess,
  minting: Schema.Boolean,
  code: Schema.NullOr(AgentsMcpCode),
  /** The clock the code's countdown reads, ticked each second while a code is live. */
  nowMs: Schema.Number,
  copied: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** The environment the wizard is for: the props' one, else the primary once known. */
  environmentId: Schema.NullOr(EnvironmentId),
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  /** The environment's `mcpApprovalCodes` capability; null until its config loads. */
  approvalCodes: Schema.NullOr(Schema.Boolean),
  /** apps/web's gate check: idle, running, or its answer and the server check it counts from. */
  check: Schema.Union([
    Schema.Literals(["idle", "running"]),
    Schema.Struct({
      result: Schema.NullOr(EnvironmentConnectReachability),
      since: Schema.NullOr(Schema.String),
    }),
  ]),
  /** The link state from before the running check, for afterFailedCheck. */
  checkPrior: Schema.NullOr(EnvironmentCloudLinkStateResult),
  connecting: Schema.Boolean,
  operationError: Schema.NullOr(MarkedText),
  tunnelLimit: Schema.NullOr(Schema.Number),
});
type UseInAnotherAppModel = typeof UseInAnotherAppModel.Type;

type Queries = {
  readonly access: AsyncResult.AsyncResult<CloudLinkAccess, never>;
  readonly link: AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult | null, MarkedText>;
};

/** apps/web's useGate for this machine; the wizard opens only from its own Sharing & access. */
const gateOf = (model: UseInAnotherAppModel, queries: Queries, m: M): McpGate => {
  const auth = model.auth;
  const signedIn =
    auth?.status === "signed-in" ? true : auth?.status === "signed-out" ? false : undefined;
  if (signedIn === true && !AsyncResult.isSuccess(queries.access)) return { kind: "checking" };
  const linkState = AsyncResult.isSuccess(queries.link) ? queries.link.value : null;
  const reported = linkState?.reachability;
  const check = model.check;
  return resolveMcpGate({
    signedIn,
    connected: true,
    approvalCodes: model.approvalCodes ?? undefined,
    canReadRelay: AsyncResult.isSuccess(queries.access) && queries.access.value.canReadRelay,
    linkState,
    linkStateError: AsyncResult.isFailure(queries.link)
      ? Option.match(AsyncResult.error(queries.link), {
          onNone: () => m(msg("Could not read T3 Connect link state.")),
          onSome: (text) => resolveMarkedText(text, m),
        })
      : null,
    thisMachine: true,
    relay: { status: "loading" },
    reachability:
      typeof check === "string"
        ? "checking"
        : reported !== undefined && check.since !== null && reported.checkedAt > check.since
          ? reported
          : check.result,
  });
};

const appOf = (appId: string | null): AgentsMcpApp | null =>
  AGENTS_MCP_APPS.find((app) => app.id === appId) ?? null;

/** apps/web's WizardSteps. */
const WizardSteps = (h: H, current: number, m: M) =>
  h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      STEPS.map((label, index) =>
        h.li
          .key(String(index))
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("disabled", index > current ? "" : undefined)
              .attr("aria-current", index === current ? "step" : undefined)
              .attr("aria-label", m(msg`${{ step: m(label) }}, step ${{ number: index + 1 }}`))
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                index === current &&
                  "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!",
              )
              .on("click", UseInAnotherAppMessage.PressedStep({ step: index }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < current
                      ? "bg-primary text-primary-foreground ring-primary"
                      : index === current
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(index < current ? LucideIcon(h, Check, { size: 16 }) : `${index + 1}`),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    index === current ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(m(label)),
              ),
          ),
      ),
    );

const CopyRow = (h: H, id: string, label: string, value: string, copied: string | null, m: M) =>
  h.div
    .class("flex min-w-0 items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2")
    .children(
      h.span.class("shrink-0 text-xs text-muted-foreground").children(label),
      h.span.class("min-w-0 flex-1 truncate font-mono text-sm").children(value),
      Button(h, {
        variant: "ghost",
        size: "icon-xs",
        onPress: UseInAnotherAppMessage.PressedCopy({ text: value, label: id }),
      })
        .attr("aria-label", m(msg`Copy ${{ label }}`))
        .children(LucideIcon(h, copied === id ? Check : Copy, { size: 14 })),
    );

const TextButton = (h: H, onPress: Msg, label: string) =>
  h.button
    .attr("type", "button")
    .class(
      "block text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:underline",
    )
    .on("click", onPress)
    .children(label);

const APP_TILE_CLASS =
  "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-primary/8";

const AppStep = (h: H, model: UseInAnotherAppModel, m: M) =>
  h.section.class("space-y-3").children(
    h.h3.class("text-sm font-medium").children(m(msg("Which app?"))),
    h.div.class("grid grid-cols-3 gap-2 sm:grid-cols-4").children(
      AGENTS_MCP_APPS.map((app) =>
        h.button
          .key(app.id)
          .attr("type", "button")
          .attr("aria-pressed", model.appId === app.id ? "true" : "false")
          .class(
            "flex min-w-0 flex-col items-center gap-2 rounded-lg border border-transparent px-1 py-3",
            APP_TILE_CLASS,
          )
          .on("click", UseInAnotherAppMessage.PickedApp({ appId: app.id }))
          .children(
            h.img
              .attr("src", app.logo)
              .attr("alt", "")
              .class("size-10 rounded-lg ring-1 ring-black/10 dark:ring-white/12"),
            h.span
              .class("max-w-full truncate whitespace-nowrap text-xs font-medium")
              .children(app.name),
          ),
      ),
    ),
    h.button
      .attr("type", "button")
      .attr("aria-pressed", model.appId === OTHER_APP ? "true" : "false")
      .class(
        "w-full rounded-lg border border-border px-3 py-2.5 text-sm font-medium",
        APP_TILE_CLASS,
      )
      .on("click", UseInAnotherAppMessage.PickedApp({ appId: OTHER_APP }))
      .children(m(msg("Something else…"))),
  );

const ACCESS_ICONS: Readonly<Record<AuthMcpClientAccess, IconNode>> = {
  "read-only": Eye,
  "approval-required": Lock,
  "auto-accept-edits": PenLine,
  auto: ShieldCheck,
  "full-access": ShieldOff,
};

/** apps/web's Access step: one card per level, as its `AccessOption` radios. */
const AccessStep = (h: H, model: UseInAnotherAppModel, m: M) => {
  const app = appOf(model.appId);
  const heading = app ? m(msg`What can ${{ app: app.name }} do?`) : m(msg("What can the app do?"));
  return h.section.class("space-y-3").children(
    h.h3.class("text-sm font-medium").children(heading),
    RadioGroup.Root(h, {
      key: "mcp-access",
      props: {
        value: model.access,
        items: AGENTS_ACCESS_LEVELS.map((level) => ({ value: level.access })),
      },
      onEmit: ({ value }) => {
        const level = AGENTS_ACCESS_LEVELS.find((entry) => entry.access === value);
        return level ? UseInAnotherAppMessage.ChangedAccess({ access: level.access }) : undefined;
      },
      view: (radioGroup) =>
        radioGroup
          .root(h.div.attr("data-slot", "radio-group").class("flex flex-col gap-2"))
          .attr("aria-label", heading)
          .children(
            AGENTS_ACCESS_LEVELS.map((level) => {
              const selected = level.access === model.access;
              return radioGroup
                .radio({
                  element: h.button.class(
                    "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-[background-color,border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                    selected
                      ? "border-primary bg-background ring-2 ring-inset ring-primary/25 dark:border-transparent dark:bg-primary/10 dark:ring-1 dark:ring-primary/30"
                      : "border-border bg-background hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                  ),
                  value: level.access,
                })
                .key(level.access)
                .children(
                  h.span
                    .class(
                      "mt-0.5 flex shrink-0",
                      selected ? "text-primary" : "text-muted-foreground",
                    )
                    .children(LucideIcon(h, ACCESS_ICONS[level.access])),
                  h.span
                    .class("min-w-0")
                    .children(
                      h.span
                        .class("block text-sm font-medium text-foreground")
                        .children(m(level.label)),
                      h.span
                        .class("block text-xs text-muted-foreground")
                        .children(
                          level.access === "full-access"
                            ? m(msg("Runs commands and edits files without asking"))
                            : m(level.description),
                        ),
                    ),
                );
            }),
          ),
    }),
  );
};

const secondsLeft = (code: AgentsMcpCode, nowMs: number) =>
  Math.max(0, Math.floor((Date.parse(code.expiresAt) - nowMs) / 1000));

/** apps/web's ApprovalCode. */
const ApprovalCode = (h: H, model: UseInAnotherAppModel, m: M) => {
  const left = model.code === null ? 0 : secondsLeft(model.code, model.nowMs);
  const live = model.code !== null && left > 0;
  return h.div.class("space-y-1.5").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.span
        .class("text-sm")
        .children(m(msg`Code to approve ${{ level: accessLevelLabel(model.access, m) }}`)),
      live
        ? null
        : Button(h, {
            size: "sm",
            variant: "outline",
            disabled: model.minting,
            onPress: UseInAnotherAppMessage.PressedGetCode(),
          }).children(
            model.minting
              ? m(msg("Getting code…"))
              : model.code === null
                ? m(msg("Get code"))
                : m(msg("New code")),
          ),
    ),
    model.code === null
      ? null
      : live
        ? [
            CopyRow(
              h,
              "code",
              m(msg({ context: "approval code" })`Code`),
              model.code.credential,
              model.copied,
              m,
            ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg`Expires ${{ time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` }} · one use`,
                ),
              ),
          ]
        : h.p.class("text-xs text-muted-foreground").children(m(msg("The code expired."))),
    model.error
      ? h.p.attr("role", "alert").class("text-xs text-destructive-foreground").children(model.error)
      : null,
  );
};

const ConnectStep = (h: H, model: UseInAnotherAppModel, url: string, m: M) => {
  const app = appOf(model.appId);
  const urlRow = CopyRow(h, "url", m(msg("URL")), url, model.copied, m);
  if (app === null || model.otherWay) {
    const message = app?.handoff.kind === "copy-message" ? app.handoff.message(url) : null;
    return h.section
      .class("space-y-4")
      .children(
        urlRow,
        message
          ? CopyRow(
              h,
              "message",
              m(msg({ context: "message to send" })`Message`),
              message,
              model.copied,
              m,
            )
          : null,
        h.ol
          .class("list-decimal space-y-1 ps-5 text-sm")
          .children(
            (app?.steps ?? OTHER_MCP_APP_STEPS).map((step) => h.li.key(step).children(m(step))),
          ),
        app === null
          ? h.p
              .class("text-xs text-muted-foreground")
              .children(m(msg("Apps that require their own client ID cannot connect.")))
          : app.docs
            ? LinkButton(h, { href: app.docs, variant: "link", size: "compact" }).children(
                m(msg`${{ app: app.name }} help`),
              )
            : null,
        ApprovalCode(h, model, m),
        app === null
          ? null
          : TextButton(
              h,
              UseInAnotherAppMessage.ToggledOtherWay(),
              app.handoff.kind === "commands"
                ? m(msg("Back to commands"))
                : m(msg("Back to one click")),
            ),
      );
  }
  const action = mcpHandoffAction(app, url, m);
  const commands = app.handoff.kind === "commands" ? app.handoff.commands(url) : [];
  return h.section.class("space-y-4").children(
    commands.length > 0
      ? h.div
          .class("space-y-2")
          .children(
            commands.map((command, index) =>
              h.div
                .key(command)
                .children(
                  CopyRow(
                    h,
                    `step-${index}`,
                    m(msg`Step ${{ number: index + 1 }}`),
                    command,
                    model.copied,
                    m,
                  ),
                ),
            ),
          )
      : action
        ? h.div.class("flex flex-wrap items-center gap-2").children(
            LinkButton(h, { href: action.link, size: "sm" })
              .on(
                "click",
                action.copy === null
                  ? UseInAnotherAppMessage.ToggledOtherWay()
                  : UseInAnotherAppMessage.PressedCopy({ text: action.copy, label: "handoff" }),
              )
              .children(action.label),
            app.note ? h.span.class("text-xs text-muted-foreground").children(m(app.note)) : null,
          )
        : null,
    urlRow,
    ApprovalCode(h, model, m),
    TextButton(h, UseInAnotherAppMessage.ToggledOtherWay(), m(msg("Set up another way"))),
  );
};

/** apps/web's GateMessage. */
const GateMessage = <R = never>(
  h: H,
  title: string,
  lines: ReadonlyArray<string> = [],
  action: View.Content<Msg, R> | null = null,
) =>
  h.section
    .class("space-y-3")
    .children(
      h.h3.class("text-base font-medium").children(title),
      lines.length > 0
        ? h.div
            .class("space-y-1 text-sm text-muted-foreground")
            .children(lines.map((line) => h.p.key(line).children(line)))
        : null,
      action,
    );

/** apps/web's GateScreen: why the wizard cannot go on yet, and what to do about it. */
const GateScreen = (
  h: H,
  gate: McpGate,
  model: UseInAnotherAppModel,
  queries: Queries,
  name: string,
  m: M,
) => {
  const linkState = AsyncResult.isSuccess(queries.link) ? queries.link.value : null;
  const checkAgain = Button(h, {
    variant: "outline",
    onPress: UseInAnotherAppMessage.PressedCheckAgain({ prior: linkState }),
  }).children(m(msg("Check again")));
  const offlineTitle = m(msg`${{ environment: name }}'s T3 Connect is offline`);
  const cannotCheckTitle = m(msg`Can't check T3 Connect on ${{ environment: name }}`);
  const connecting = model.connecting;
  switch (gate.kind) {
    case "checking":
      return h.p
        .attr("role", "status")
        .class("flex items-center gap-2 text-sm text-muted-foreground")
        .children(Spinner(h, { resolve: m }), m(msg("Checking T3 Connect…")));
    case "sign-in":
      return GateMessage(
        h,
        m(msg("Sign in to T3 Connect")),
        [
          m(
            msg`Apps like Poke and Claude run in the cloud. They need a public address to reach ${{ environment: name }}.`,
          ),
          m(
            msg`T3 Connect gives ${{ environment: name }} that address. Each app still needs your approval.`,
          ),
        ],
        Button(h, { onPress: UseInAnotherAppMessage.PressedSignIn() }).children(
          m(msg("Sign in to T3 Connect")),
        ),
      );
    case "disconnected":
      return GateMessage(h, m(msg`Connect to ${{ environment: name }} first.`));
    case "update":
      return GateMessage(h, m(msg`Update T3 Code on ${{ environment: name }}`));
    case "no-relay-read":
      return GateMessage(h, cannotCheckTitle, [
        m(msg`This device needs the View relay permission on ${{ environment: name }}.`),
      ]);
    case "error":
      return GateMessage(h, cannotCheckTitle, [m(gate.message)], checkAgain);
    case "turn-on":
    case "offline": {
      if (gate.kind === "offline" && !connecting) {
        const reachability = gate.reachability;
        return GateMessage(
          h,
          reachability ? offlineTitle : cannotCheckTitle,
          reachability ? [reachability.reason, m(msg`Fix: ${{ fix: reachability.fix }}`)] : [],
          checkAgain,
        );
      }
      const access = AsyncResult.isSuccess(queries.access) ? queries.access.value : null;
      const turnOnHere = resolveT3ConnectTurnOn({
        // Unknown while loading and on older servers, which keep today's switch in Settings.
        linkableHere: linkState?.linkableHere ?? true,
        cloudConfigured: hasCloudPublicConfig(),
        canReadRelay: access?.canReadRelay ?? false,
        canWriteRelay: (access?.canWriteRelay ?? false) && (access?.canConfigureRelay ?? false),
        connectDenial: managedCapabilityDenial(access?.managedPolicy ?? undefined, "connect", m),
      });
      return GateMessage(
        h,
        m(msg`Turn on T3 Connect for ${{ environment: name }}`),
        [
          m(msg`${{ environment: name }} gets a public https address, with no router setup.`),
          m(msg("Only apps you approve can use it. You can turn it off in Settings.")),
        ],
        turnOnHere.kind === "here"
          ? h.div.class("space-y-2").children(
              Button(h, {
                disabled: connecting,
                onPress: UseInAnotherAppMessage.PressedTurnOn({
                  publish: linkState?.publishAgentActivity ?? false,
                }),
              }).children(connecting ? m(msg("Connecting…")) : m(msg("Turn on"))),
              model.operationError
                ? h.p
                    .attr("role", "alert")
                    .class("text-xs text-destructive-foreground")
                    .children(resolveMarkedText(model.operationError, m))
                : null,
              model.tunnelLimit !== null
                ? h.div.class("space-y-2").children(
                    h.p
                      .attr("role", "alert")
                      .class("text-sm text-destructive-foreground")
                      .children(m(msg("Your T3 Connect account is out of tunnels."))),
                    Button(h, {
                      variant: "outline",
                      size: "sm",
                      onPress: UseInAnotherAppMessage.PressedManageTunnels(),
                    }).children(m(msg("Manage tunnels"))),
                  )
                : null,
            )
          : turnOnHere.kind === "policy"
            ? h.div.children(h.p.class("text-sm text-muted-foreground").children(turnOnHere.reason))
            : h.div.class("space-y-2 text-sm").children(
                // apps/web's CommandBlock: the command with a prompt and a copy button.
                h.div
                  .class(
                    "flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5 font-mono text-sm",
                  )
                  .children(
                    h.span.class("min-w-0 truncate").children(
                      h.span.class("mr-2 text-muted-foreground").children("$"),
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- a shell command
                      "t3 connect link",
                    ),
                    CopyButton(h, {
                      key: "copy-connect-link",
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- a shell command
                      text: "t3 connect link",
                      label: m(msg("Copy command")),
                      variant: "ghost",
                      size: "icon-xs",
                      iconOnly: true,
                    }),
                  ),
                h.p.children(m(msg`Restart T3 Code on ${{ environment: name }}.`)),
                checkAgain,
              ),
      );
    }
    case "open":
      return null;
  }
};

const checkCommand = (environmentId: EnvironmentId) =>
  RunReachabilityCheck.make({ environmentId }).pipe(
    Command.map((result) => UseInAnotherAppMessage.CompletedCheck(result)),
  );

export const UseInAnotherAppDialog = Html.component({
  name: "UseInAnotherAppDialog",
  props: Schema.Struct({
    environmentLabel: Schema.NullOr(Schema.String),
    /** The environment to connect; absent is the primary, the only one this app offers it for. */
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  }),
  model: UseInAnotherAppModel,
  message: UseInAnotherAppMessage,
  events: UseInAnotherAppDialogEvents,
  reads: { i18n: I18n },
  restore: false,
  queries: {
    access: {
      query: GetConnectAccess,
      args: ({ model }) =>
        model.environmentId === null || model.auth?.status !== "signed-in"
          ? undefined
          : { environmentId: model.environmentId },
    },
    link: {
      query: WatchCloudLinkState,
      args: ({ model, queries }) =>
        model.environmentId === null ||
        !AsyncResult.isSuccess(queries.access) ||
        !queries.access.value.canReadRelay
          ? undefined
          : {
              environmentId: model.environmentId,
              // Polls while the tunnel starts or is in use, so the URL goes away if the host turns
              // its tunnel off; the server has no push.
              pollSeconds: model.connecting || typeof model.check !== "string" ? 5 : 30,
            },
    },
  },
})
  .make({
    init: () => ({
      step: 0,
      appId: null,
      otherWay: false,
      access: "auto",
      minting: false,
      code: null,
      nowMs: 0,
      copied: null,
      error: null,
      environmentId: null,
      auth: null,
      approvalCodes: null,
      check: "idle",
      checkPrior: null,
      connecting: false,
      operationError: null,
      tunnelLimit: null,
    }),
    subscriptions: ({ model, props, queries }) => [
      hasCloudPublicConfig()
        ? cloudAuthSubscription("mcp-gate-auth", (auth) =>
            UseInAnotherAppMessage.ReceivedCloudAuth({ auth }),
          )
        : null,
      props.environmentId
        ? Subscription.make("mcp-gate-environment", props.environmentId, (environmentId) =>
            Stream.succeed(UseInAnotherAppMessage.ReceivedPrimaryEnvironment({ environmentId })),
          )
        : primaryEnvironmentSubscription("mcp-gate-primary", (environmentId) =>
            UseInAnotherAppMessage.ReceivedPrimaryEnvironment({ environmentId }),
          ),
      Subscription.make(
        "mcp-gate-approval-codes",
        Stream.unwrap(
          Effect.map(Effect.service(ServerConfig.ServerConfig), (service) =>
            service.config.pipe(
              Stream.map((config) => config.environment.capabilities.mcpApprovalCodes === true),
              Stream.changes,
              Stream.map((approvalCodes) =>
                UseInAnotherAppMessage.ReceivedApprovalCodes({ approvalCodes }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      // Asks the server to check its tunnel once one exists. A cached link state can name a
      // tunnel on a disconnected machine; checking it would fail and spend the automatic check.
      model.check === "idle" &&
      AsyncResult.isSuccess(queries.link) &&
      queries.link.value !== null &&
      isManagedTunnelActive(queries.link.value, undefined)
        ? Subscription.make(
            "mcp-gate-auto-check",
            Stream.succeed(
              UseInAnotherAppMessage.RequestedAutoCheck({ prior: queries.link.value }),
            ),
          )
        : null,
      // A tunnel that went away takes its check with it, so a new one is checked before it opens.
      typeof model.check !== "string" &&
      AsyncResult.isSuccess(queries.link) &&
      (queries.link.value === null || !isManagedTunnelActive(queries.link.value, undefined))
        ? Subscription.make(
            "mcp-gate-lost-tunnel",
            Stream.succeed(UseInAnotherAppMessage.LostTunnel()),
          )
        : null,
      // An opened tunnel ends the attempt, so a tunnel turned off later offers Turn on again.
      model.connecting && gateOf(model, queries, mSource).kind === "open"
        ? Subscription.make(
            "mcp-gate-opened",
            Stream.succeed(UseInAnotherAppMessage.OpenedTunnel()),
          )
        : null,
      // Stops showing Connecting once a started tunnel has had time to come up.
      model.connecting
        ? Subscription.make(
            "mcp-gate-connecting",
            Stream.fromEffect(Effect.sleep("90 seconds")).pipe(
              Stream.map(() => UseInAnotherAppMessage.TimedOutConnecting()),
            ),
          )
        : null,
      model.code !== null && secondsLeft(model.code, model.nowMs) > 0
        ? Subscription.make(
            `mcp-code-countdown:${model.code.credential}`,
            Stream.tick("1 second").pipe(
              Stream.mapEffect(() =>
                Effect.map(Clock.currentTimeMillis, (nowMs) =>
                  UseInAnotherAppMessage.Ticked({ nowMs }),
                ),
              ),
            ),
          )
        : null,
    ],
    update: {
      RequestedClose: ($) => $.emit(UseInAnotherAppDialogEvents.Closed()),
      PickedApp: ($, { appId }) => $.evolve({ appId, otherWay: appId === OTHER_APP, copied: null }),
      PressedStep: ($, { step }) => (step <= $.model.step ? $.evolve({ step }) : $.model),
      PressedNext: ($) =>
        $.model.appId === null ? $.model : $.evolve({ step: (step) => Math.min(step + 1, 2) }),
      PressedBack: ($) => $.evolve({ step: (step) => Math.max(step - 1, 0) }),
      ToggledOtherWay: ($) => $.evolve({ otherWay: (otherWay) => !otherWay }),
      ChangedAccess: ($, { access }) => $.evolve({ access, code: null }),
      PressedGetCode: ($) =>
        $.model.minting
          ? $.model
          : $.evolve({ minting: true, error: null }).run(
              MintMcpCode.make({ access: $.model.access }).pipe(
                Command.match({
                  onSuccess: ({ code, nowMs }) =>
                    UseInAnotherAppMessage.CompletedMintCode({ code, nowMs, error: null }),
                  onFailure: (error) =>
                    UseInAnotherAppMessage.CompletedMintCode({
                      code: null,
                      nowMs: null,
                      error: SettingsAgentsApi.settingsAgentsErrorText(error),
                    }),
                }),
              ),
            ),
      CompletedMintCode: ($, { code, nowMs, error }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          minting: false,
          code,
          nowMs: nowMs ?? $.model.nowMs,
          error:
            error === null
              ? null
              : m(
                  msg`Could not get a code from ${{ environment: $.props.environmentLabel ?? "T3 Code" }}. Try again.`,
                ),
        });
      },
      PressedCopy: ($, { text, label }) =>
        $.run(
          CopyAgentsText.make({ text, label }).pipe(
            Command.match({
              onSuccess: () => UseInAnotherAppMessage.CompletedCopy({ label, error: null }),
              onFailure: (error) =>
                UseInAnotherAppMessage.CompletedCopy({ label, error: error.message }),
            }),
          ),
        ),
      CompletedCopy: ($, { label, error }) =>
        error === null ? $.evolve({ copied: label }) : $.evolve({ error }),
      Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
      ReceivedPrimaryEnvironment: ($, { environmentId }) => $.evolve({ environmentId }),
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      ReceivedApprovalCodes: ($, { approvalCodes }) => $.evolve({ approvalCodes }),
      RequestedAutoCheck: ($, { prior }) =>
        $.model.environmentId === null || $.model.check === "running"
          ? $.model
          : $.evolve({ check: "running", checkPrior: prior }).run(
              checkCommand($.model.environmentId),
            ),
      PressedCheckAgain: ($, { prior }) =>
        $.model.environmentId === null || $.model.check === "running"
          ? $.model
          : $.evolve({ check: "running", checkPrior: prior }).run(
              checkCommand($.model.environmentId),
            ),
      CompletedCheck: ($, { reachability, latest }) =>
        $.evolve({
          check:
            reachability !== null
              ? { result: reachability, since: reachability.checkedAt }
              : afterFailedCheck($.model.checkPrior, latest),
          checkPrior: null,
        }),
      PressedTurnOn: ($, { publish }) => {
        const environmentId = $.model.environmentId;
        if (environmentId === null || $.model.connecting) return $.model;
        return $.evolve({ connecting: true, operationError: null, tunnelLimit: null }).run(
          TurnOnT3Connect.make({ environmentId, publish }).pipe(
            Command.map((outcome) => UseInAnotherAppMessage.CompletedTurnOn({ outcome })),
          ),
        );
      },
      CompletedTurnOn: ($, { outcome }) => {
        if (outcome.ok) return $.model;
        const step = $.evolve({
          connecting: false,
          operationError: outcome.error,
          tunnelLimit: outcome.tunnelLimit,
        });
        if (outcome.reason === null) return step;
        const m = messagesFor($.reads.i18n.locale);
        return step.send(
          Toast.Owner,
          Toast.add({
            id: "t3-connect-update",
            variant: "error",
            title: m(msg("Could not update T3 Connect")),
            description: resolveMarkedText(outcome.reason, m),
          }),
        );
      },
      TimedOutConnecting: ($) => $.evolve({ connecting: false }),
      OpenedTunnel: ($) => $.evolve({ connecting: false }),
      LostTunnel: ($) =>
        $.model.check === "running" ? $.model : $.evolve({ check: "idle", checkPrior: null }),
      // Clerk's sign-in is its own modal, so this dialog closes first.
      // Closing unmounts this dialog, which would cancel the sign-in before Clerk opens it, so
      // the dialog closes once the modal is up.
      PressedSignIn: ($) =>
        $.run(
          OpenCloudSignInDetached.make({}).pipe(
            Command.map(() => UseInAnotherAppMessage.OpenedSignIn()),
          ),
        ),
      OpenedSignIn: ($) => $.emit(UseInAnotherAppDialogEvents.Closed()),
      // apps/web's ManageAccessButton opens Sharing & access, the only page that opens this dialog.
      PressedManageTunnels: ($) => $.emit(UseInAnotherAppDialogEvents.Closed()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const label = h.props.environmentLabel;
      const title = `${m(msg("Use T3 Code in another app (MCP)"))} · ${label ?? "T3 Code"}`;
      const available = label !== null && hasCloudPublicConfig();
      const queries: Queries = { access: h.queries.access, link: h.queries.link };
      const gate = available ? gateOf(model, queries, m) : null;
      const open = gate?.kind === "open";
      return Dialog.Root(h, {
        key: "use-in-another-app",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => UseInAnotherAppMessage.RequestedClose() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "xl",
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(title),
                open ? WizardSteps(h, model.step, m) : null,
              ),
              Dialog.Panel(h, { variant: "wizard" }).children(
                gate?.kind === "open"
                  ? model.step === 0
                    ? AppStep(h, model, m)
                    : model.step === 1
                      ? AccessStep(h, model, m)
                      : ConnectStep(h, model, gate.mcpUrl, m)
                  : gate !== null
                    ? GateScreen(h, gate, model, queries, label ?? "T3 Code", m)
                    : h.section
                        .class("space-y-3")
                        .children(
                          h.h3
                            .class("text-base font-medium")
                            .children(
                              label === null
                                ? m(msg("Connect to an environment first."))
                                : m(msg("T3 Connect is not available in this build.")),
                            ),
                        ),
              ),
              open
                ? Dialog.Footer(h, { variant: "bare" }).children(
                    model.step === 1
                      ? Button(h, {
                          variant: "outline",
                          onPress: UseInAnotherAppMessage.PressedBack(),
                        }).children(m(msg("Back")))
                      : null,
                    model.step === 2
                      ? Button(h, { onPress: UseInAnotherAppMessage.RequestedClose() }).children(
                          m(msg("Done")),
                        )
                      : Button(h, {
                          disabled: model.appId === null,
                          onPress: UseInAnotherAppMessage.PressedNext(),
                        }).children(m(msg("Next"))),
                  )
                : null,
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide([
      MintMcpCode.layer,
      CopyAgentsText.layer,
      GetConnectAccess.layer,
      WatchCloudLinkState.layer,
      TurnOnT3Connect.layer,
      RunReachabilityCheck.layer,
      OpenCloudSignInDetached.layer,
    ]),
  );
