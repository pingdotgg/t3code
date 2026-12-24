import type * as View from "effect/ui/View";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check } from "lucide";

import { isLocalEnvironmentDisabled } from "../../cloud/hostedApp.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { CloudAuthState } from "../../services/CloudAuth.ts";
import { Button, CopyButton, Empty, LucideIcon } from "../../ui/index.ts";
import { CloudEnvironmentSelectRows } from "../cloud/CloudEnvironmentSelectRows.ts";
import { cloudAuthSubscription, OpenCloudSignIn } from "../cloud/t3ConnectCommands.ts";
import { workspaceAreaAttrs } from "./workspaceFocus.ts";

// apps/web/src/components/HostedEmptyState.tsx: the hosted app's home before any computer is
// added, which says how to run T3 Code on one and connect it here.

const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";
// Read before any thread retitles the page.
const APP_NAME = typeof document === "undefined" ? "T3 Code" : document.title;

const HostedEmptyStateMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuthState },
  PressedSignIn: {},
  PressedOpenEnvironments: {},
});
type Msg = typeof HostedEmptyStateMessage.Type;
type H = Html.H<Msg>;

export const HostedEmptyStateEvents = UiSchema.TaggedEnum({
  RequestedEnvironments: {},
});

export const HostedEmptyState = Html.component({
  name: "HostedEmptyState",
  props: Schema.Struct({}),
  model: Schema.Struct({ auth: Schema.NullOr(CloudAuthState) }),
  message: HostedEmptyStateMessage,
  events: HostedEmptyStateEvents,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ auth: null }),
    subscriptions: () => [
      hasCloudPublicConfig() &&
        cloudAuthSubscription("hosted-home-auth", (auth) =>
          HostedEmptyStateMessage.ReceivedCloudAuth({ auth }),
        ),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
      PressedOpenEnvironments: ($) => $.emit(HostedEmptyStateEvents.RequestedEnvironments()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const localOff = isLocalEnvironmentDisabled();
      const cloud = hasCloudPublicConfig();
      return h.main
        .attrs(workspaceAreaAttrs("home", 1))
        .attr("aria-label", m(msg("Home")))
        .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background")
        .children(
          h.header
            .class(
              "workspace-titlebar flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-5",
            )
            .children(
              h.span
                .class("text-sm font-medium text-foreground md:text-muted-foreground/60")
                .children(APP_NAME),
            ),
          Empty(h, {
            title: localOff ? m(msg("This computer is off")) : m(msg("No computer connected")),
            description: localOff
              ? m(msg("Turn it back on, or connect a different computer."))
              : cloud
                ? m(msg("Your agents run on your computer."))
                : m(msg("Your agents run on your computer. Start T3 Code there first.")),
            children: [
              localOff
                ? Button(h, {
                    size: "sm",
                    onPress: HostedEmptyStateMessage.PressedOpenEnvironments(),
                  }).children(m(msg("Open Environments")))
                : h.ol
                    .class("w-full space-y-4 text-left")
                    .children(...(cloud ? connectSteps(h, m, model.auth) : pairingSteps(h, m))),
            ],
          }),
        );
    },
  })
  .pipe(Component.provide(OpenCloudSignIn.layer));

const connectSteps = (h: H, m: M, auth: CloudAuthState | null) => {
  const status = auth?.status ?? "loading";
  const signedIn = status === "signed-in";
  return [
    setupStep(
      h,
      1,
      status === "failed"
        ? Button(h, { size: "sm", onPress: HostedEmptyStateMessage.PressedSignIn() }).children(
            m(msg("Retry sign-in")),
          )
        : signedIn
          ? h.p
              .class("flex items-center gap-1.5 text-muted-foreground")
              .children(LucideIcon(h, Check, { size: 16 }), m(msg("Signed in")))
          : Button(h, {
              size: "sm",
              disabled: status === "loading",
              onPress: HostedEmptyStateMessage.PressedSignIn(),
            }).children(m(msg("Sign in"))),
    ),
    setupStep(
      h,
      2,
      ...runOnComputer(h, m, "t3 connect"),
      signedIn ? h.div.class("mt-4").children(CloudEnvironmentSelectRows(h, { props: {} })) : null,
    ),
  ];
};

const pairingSteps = (h: H, m: M) => [
  setupStep(h, 1, ...runOnComputer(h, m, "t3 pair")),
  setupStep(
    h,
    2,
    Button(h, { size: "sm", onPress: HostedEmptyStateMessage.PressedOpenEnvironments() }).children(
      m(msg("Add pairing link")),
    ),
  ),
];

const setupStep = <C extends View.Children<Msg>>(h: H, number: number, ...children: C) =>
  h.li
    .class("flex gap-3")
    .children(
      h.span.class("w-2 shrink-0 pt-1 text-muted-foreground").children(String(number)),
      h.div.class("min-w-0 flex-1").children(...children),
    );

const runOnComputer = (h: H, m: M, command: string) => [
  h.p.children(m(msg("Run on your computer:"))),
  installCommands(h, m, command),
  h.a
    .class(
      "mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground",
    )
    .attr("href", DESKTOP_DOWNLOAD_URL)
    .attr("target", "_blank")
    .attr("rel", "noreferrer noopener")
    .children(m(msg("Or download the desktop app"))),
];

/**
 * apps/web's InstallT3Commands: install `t3`, then run `command`. Both installers show, as the
 * browser showing them is often not the computer being set up.
 */
const installCommands = (h: H, m: M, command: string) =>
  h.div
    .class("mt-2 space-y-2")
    .children(
      h.p.class("text-xs text-muted-foreground").children("macOS, Linux"),
      commandBlock(h, m, "curl -fsSL https://t3.codes/install.sh | sh"),
      h.p.class("text-xs text-muted-foreground").children("Windows (PowerShell)"),
      commandBlock(h, m, "irm https://t3.codes/install.ps1 | iex"),
      h.p.class("text-xs text-muted-foreground").children(m(msg("Then"))),
      commandBlock(h, m, command),
      h.p
        .class("text-xs text-muted-foreground")
        .children(
          ...codeSentence(
            h,
            m(
              msg`Skip the install if you already have ${{ tool: CODE }}. If ${{ tool2: CODE }} is not found after installing, add the folder the installer names to your PATH.`,
            ),
          ),
        ),
    );

// Stands in for `t3` in the sentence above, which draws it as code.
const CODE = "";

const codeSentence = (h: H, sentence: string) =>
  sentence
    .split(CODE)
    .flatMap((part, index) =>
      index === 0 ? [part] : [h.code.class("font-mono").children("t3"), part],
    );

/** apps/web's CommandBlock: the command after a prompt, with a copy button. */
const commandBlock = (h: H, m: M, command: string) =>
  h.div
    .class(
      "flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5 font-mono text-sm",
    )
    .children(
      h.span
        .class("min-w-0 truncate")
        .children(h.span.class("mr-2 text-muted-foreground").children("$"), command),
      CopyButton(h, {
        key: `copy:${command}`,
        text: command,
        label: m(msg("Copy command")),
        variant: "ghost",
        size: "icon-xs",
        iconOnly: true,
      }),
    );
