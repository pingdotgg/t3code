import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import type { RelayClientInstallProgressStage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Download } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as RelayClientInstall from "../../services/RelayClientInstall.ts";
import { Button, Dialog, LucideIcon } from "../../ui/index.ts";

// Port of apps/web/src/components/cloud/RelayClientInstallDialog.tsx.

const INSTALL_STEPS: ReadonlyArray<{
  readonly stage: RelayClientInstallProgressStage;
  readonly label: string;
}> = [
  { stage: "checking", label: msg("Checking current installation") },
  { stage: "waiting_for_lock", label: msg("Waiting for installer") },
  { stage: "downloading", label: msg("Downloading relay client") },
  { stage: "verifying", label: msg("Verifying download") },
  { stage: "installing", label: msg("Installing relay client") },
  { stage: "validating", label: msg("Validating executable") },
  { stage: "activating", label: msg("Activating installation") },
];

class RespondToRelayClientInstall extends Command.Service<RespondToRelayClientInstall>()(
  "t3-connect/RespondToRelayClientInstall",
  { args: { confirmed: Schema.Boolean } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const install = yield* RelayClientInstall.RelayClientInstall;
      return ({ confirmed }) => install.respond(confirmed);
    }),
  );
}

const RelayClientInstallDialogMessage = UiSchema.TaggedEnum({
  ReceivedInstallState: { view: RelayClientInstall.RelayClientInstallView },
  PressedCancelInstall: {},
  PressedConfirmInstall: {},
});

/** Asks before linking downloads the relay client, then shows the install's progress. */
export const RelayClientInstallDialog = Html.component({
  name: "RelayClientInstallDialog",
  props: Schema.Struct({}),
  model: Schema.Struct({ view: RelayClientInstall.RelayClientInstallView }),
  message: RelayClientInstallDialogMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ view: { status: "idle" as const } }),
    subscriptions: () => [
      Subscription.make(
        "relay-client-install",
        Stream.unwrap(
          Effect.map(Effect.service(RelayClientInstall.RelayClientInstall), (install) =>
            install.state.pipe(
              Stream.map((view) => RelayClientInstallDialogMessage.ReceivedInstallState({ view })),
            ),
          ),
        ),
      ),
    ],
    update: {
      ReceivedInstallState: ($, { view }) => $.evolve({ view }),
      PressedCancelInstall: ($) =>
        $.model.view.status === "confirming"
          ? $.run(RespondToRelayClientInstall.make({ confirmed: false }))
          : $.model,
      PressedConfirmInstall: ($) => $.run(RespondToRelayClientInstall.make({ confirmed: true })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const view = model.view;
      if (view.status === "idle") return h.div.class("hidden");
      const installing = view.status === "installing";
      const activeIndex = installing
        ? INSTALL_STEPS.findIndex(({ stage }) => stage === view.stage)
        : -1;
      const activeStep = INSTALL_STEPS[activeIndex];
      return Dialog.Root(h, {
        key: "relay-client-install",
        props: { open: true },
        onEmit: Dialog.events(h, {
          onClose: () => RelayClientInstallDialogMessage.PressedCancelInstall(),
        }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            showClose: !installing,
            resolve: m,
            children: [
              Dialog.Header(h).children(
                h.div
                  .class(
                    "flex size-9 items-center justify-center rounded-lg border border-border/70 bg-muted/60",
                  )
                  .children(
                    LucideIcon(h, Download, { size: 18 }).attr(
                      "class",
                      "size-4.5 text-muted-foreground",
                    ),
                  ),
                Dialog.Title(h, dialog).children(
                  installing ? m(msg("Installing relay client")) : m(msg("Install relay client?")),
                ),
                Dialog.Description(h, dialog).children(
                  installing
                    ? m(
                        msg(
                          "T3 Code is preparing this environment for secure access through T3 Connect.",
                        ),
                      )
                    : m(
                        msg(
                          "T3 Code needs the relay client to make this environment available through T3 Connect.",
                        ),
                      ),
                ),
              ),
              Dialog.Panel(h).children(
                installing
                  ? h.div.class("space-y-2.5").children(
                      h.div.class("flex items-center justify-between gap-3 text-sm").children(
                        h.p
                          .attr("aria-live", "polite")
                          .class("font-medium text-foreground")
                          .children(activeStep ? m(activeStep.label) : null),
                        h.p
                          .class("shrink-0 tabular-nums text-muted-foreground")
                          .children(
                            m(
                              msg`${{ step: activeIndex + 1 }} of ${{ total: INSTALL_STEPS.length }}`,
                            ),
                          ),
                      ),
                      h.progress
                        .attr("aria-label", m(msg("Relay client installation progress")))
                        .attr("max", String(INSTALL_STEPS.length))
                        .attr("value", String(activeIndex + 1))
                        .class(
                          "h-2 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary",
                        ),
                      h.p
                        .class("text-xs leading-relaxed text-muted-foreground")
                        .children(m(msg("Keep T3 Code open while the relay client is installed."))),
                    )
                  : h.div
                      .class("rounded-xl border border-border/70 bg-muted/35 p-3")
                      .children(
                        h.p
                          .class("text-sm font-medium text-foreground")
                          .children(m(msg("Managed relay client"))),
                        h.p
                          .class("mt-1 text-sm leading-relaxed text-muted-foreground")
                          .children(
                            m(
                              msg`T3 Code will download and install version ${{ version: view.version }} locally.`,
                            ),
                          ),
                      ),
              ),
              installing
                ? null
                : Dialog.Footer(h).children(
                    Button(h, {
                      variant: "outline",
                      onPress: RelayClientInstallDialogMessage.PressedCancelInstall(),
                    }).children(m(msg("Cancel"))),
                    Button(h, {
                      onPress: RelayClientInstallDialogMessage.PressedConfirmInstall(),
                    }).children(m(msg("Download and install"))),
                  ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([RespondToRelayClientInstall.layer]));
