import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { browserImportFailureMessage } from "@t3tools/client-runtime/contract-labels";
import { BrowserImportSource, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { ArrowDown, ArrowRight, Check, CircleCheck, HardDrive } from "lucide";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { desktopBridge } from "../../../lib/desktop.ts";
import { Button, Dialog, LucideIcon, Spinner } from "../../../ui/index.ts";
import {
  fullDiskAccessRecheckStep,
  ImportBrowserCookies,
  initialTargetSelection,
  initialWizardStep,
  isRetryableReason,
  ListBrowserImportSources,
  OpenFullDiskAccessSettings,
  outcomeToStep,
  refreshedSourceProfileDirectory,
  refreshedSourceStep,
  resolveWizardTarget,
  WizardStep,
  WizardTargetProfile,
  WizardTargetSelection,
} from "./browserImport.ts";

// apps/web's BrowserImportWizard: quit the browser, grant Full Disk Access, pick from and into.

const BrowserImportWizardProps = Schema.Struct({
  source: BrowserImportSource,
  environmentId: EnvironmentId,
  destinationEnvironmentName: Schema.String,
  targetProfiles: Schema.Array(WizardTargetProfile),
  canCreateProfile: Schema.Boolean,
});

const BrowserImportWizardModel = Schema.Struct({
  source: BrowserImportSource,
  step: WizardStep,
  sourceProfileDirectory: Schema.String,
  target: WizardTargetSelection,
  targetError: Schema.NullOr(Schema.String),
  fullDiskAccess: Schema.Boolean,
  checkError: Schema.Boolean,
  opening: Schema.Boolean,
  openingError: Schema.Boolean,
});
type BrowserImportWizardModel = typeof BrowserImportWizardModel.Type;

const BrowserImportWizardMessage = UiSchema.TaggedEnum({
  RequestedCloseDialog: {},
  PressedQuitBrowser: {},
  PressedAllowFullDiskAccess: {},
  PressedContinue: {},
  PickedSourceProfile: { directory: Schema.String },
  PickedTarget: { target: WizardTargetSelection },
  PressedImport: {},
  PressedRetry: {},
  CompletedImport: { step: WizardStep },
  CompletedRecheck: {
    check: Schema.Literals(["browser", "fullDiskAccess"]),
    sources: Schema.Array(BrowserImportSource),
  },
  CompletedOpenSettings: { opened: Schema.Boolean },
  CheckedFullDiskAccess: { granted: Schema.NullOr(Schema.Boolean) },
});

export const BrowserImportWizardEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** The source list the wizard re-read, for the caller's menu. */
  RefreshedSources: { sources: Schema.Array(BrowserImportSource) },
});

const PERMISSION_POLL = "1500 millis";

const fullDiskAccessChecks = Stream.concat(Stream.succeed(0), Stream.tick(PERMISSION_POLL)).pipe(
  Stream.mapEffect(() =>
    desktopBridge === undefined
      ? Effect.succeed(null)
      : Effect.tryPromise({
          try: () => desktopBridge!.checkSystemPermission("full-disk-access"),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null)),
  ),
  Stream.map((granted) => BrowserImportWizardMessage.CheckedFullDiskAccess({ granted })),
);

const cookieCountLabel = (count: number | undefined, m: MFunctionType) =>
  count === undefined
    ? undefined
    : count === 0
      ? m(msg("no cookies"))
      : m(
          msg("{count, plural, one {{formatted} cookie} other {{formatted} cookies}}", {
            count,
            formatted: count.toLocaleString(),
          }),
        );

function formatSkippedDomains(domains: ReadonlyArray<string>, m: MFunctionType): string {
  if (domains.length === 0) return "";
  if (domains.length === 1) return domains[0]!;
  if (domains.length <= 3) {
    return m(
      msg("{domains} and {last}", {
        domains: domains.slice(0, -1).join(", "),
        last: domains.at(-1),
      }),
    );
  }
  return m(
    msg("{count, plural, one {{domains} and {count} more} other {{domains} and {count} more}}", {
      domains: domains.slice(0, 3).join(", "),
      count: domains.length - 3,
    }),
  );
}

type H = Html.H<typeof BrowserImportWizardMessage.Type>;

const SelectableTile = (
  h: H,
  options: {
    readonly key: string;
    readonly selected: boolean;
    readonly title: string;
    readonly subtitle: string | undefined;
    readonly onPress: typeof BrowserImportWizardMessage.Type;
  },
) =>
  h.button
    .key(options.key)
    .attr("type", "button")
    .attr("aria-pressed", options.selected ? "true" : "false")
    .on("click", options.onPress)
    .class(
      "flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
      options.selected
        ? "border-primary bg-primary/8"
        : "border-border/60 hover:border-border hover:bg-muted/40",
    )
    .children(
      h.span
        .class("min-w-0")
        .children(
          h.span
            .class("block truncate text-sm font-medium text-foreground")
            .children(options.title),
          options.subtitle === undefined
            ? null
            : h.span
                .class("block truncate text-xs tabular-nums text-muted-foreground")
                .children(options.subtitle),
        ),
      h.span
        .class(
          "grid size-4 shrink-0 place-items-center rounded-full border",
          options.selected ? "border-primary bg-primary text-primary-foreground" : "border-input",
        )
        .children(options.selected ? LucideIcon(h, Check, { size: 10 }) : null),
    );

const Busy = (h: H, label: string) =>
  Dialog.Panel(h).children(
    h.div
      .class("flex items-center gap-3 py-2")
      .children(
        Spinner(h, { size: 20 }).class("text-muted-foreground"),
        h.span.class("text-sm text-muted-foreground").children(label),
      ),
  );

type WizardUpdate = Component.Update<
  BrowserImportWizardModel,
  typeof BrowserImportWizardMessage.Type,
  typeof BrowserImportWizardEvents.Type,
  typeof BrowserImportWizardProps.Type
>;

const runImport = ($: WizardUpdate, m: MFunctionType) => {
  if ($.model.step.step === "importing") return $.model;
  const target = resolveWizardTarget($.model.target, $.props.targetProfiles);
  if (target === undefined) {
    return $.evolve({
      step: { step: "configure" },
      targetError: m(
        msg("That profile is no longer available. Choose where to import these cookies."),
      ),
    });
  }
  return $.evolve({ step: { step: "importing" }, targetError: null }).run(
    ImportBrowserCookies.make({
      environmentId: $.props.environmentId,
      source: $.model.source,
      sourceProfileDirectory: $.model.sourceProfileDirectory,
      target,
    }).pipe(
      Command.map((outcome) =>
        BrowserImportWizardMessage.CompletedImport({ step: outcomeToStep(outcome) }),
      ),
    ),
  );
};

const recheck = ($: WizardUpdate, check: "browser" | "fullDiskAccess") =>
  $.evolve({ step: { step: "checking", check } }).run(
    ListBrowserImportSources.make().pipe(
      Command.map((sources) => BrowserImportWizardMessage.CompletedRecheck({ check, sources })),
    ),
  );

export const BrowserImportWizard = Html.component({
  name: "BrowserImportWizard",
  props: BrowserImportWizardProps,
  model: BrowserImportWizardModel,
  message: BrowserImportWizardMessage,
  events: BrowserImportWizardEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ({ props }): BrowserImportWizardModel => ({
      source: props.source,
      step: initialWizardStep(props.source),
      sourceProfileDirectory: props.source.profiles[0]?.directory ?? "",
      target: initialTargetSelection(props.canCreateProfile, props.targetProfiles),
      targetError: null,
      fullDiskAccess: false,
      checkError: false,
      opening: false,
      openingError: false,
    }),
    subscriptions: ({ model }) => [
      model.step.step === "fullDiskAccess" &&
        Subscription.make("full-disk-access", fullDiskAccessChecks),
    ],
    update: {
      RequestedCloseDialog: ($) =>
        $.model.step.step === "importing"
          ? $.model
          : $.emit(BrowserImportWizardEvents.RequestedClose()),
      PressedQuitBrowser: ($) => recheck($, "browser"),
      PressedAllowFullDiskAccess: ($) =>
        $.model.opening
          ? $.model
          : $.evolve({ opening: true, openingError: false }).run(
              OpenFullDiskAccessSettings.make().pipe(
                Command.map((opened) =>
                  BrowserImportWizardMessage.CompletedOpenSettings({ opened }),
                ),
              ),
            ),
      CompletedOpenSettings: ($, { opened }) => $.evolve({ opening: false, openingError: !opened }),
      CheckedFullDiskAccess: ($, { granted }) =>
        granted === null
          ? $.evolve({ checkError: true })
          : $.evolve({ fullDiskAccess: granted, checkError: false }),
      PressedContinue: ($) =>
        $.model.step.step !== "fullDiskAccess" || !$.model.fullDiskAccess || $.model.opening
          ? $.model
          : $.model.step.resume === "import"
            ? runImport($, messagesFor($.reads.i18n.locale))
            : recheck($, "fullDiskAccess"),
      CompletedRecheck: ($, { check, sources }) => {
        const refreshed = sources.find((source) => source.id === $.model.source.id);
        const step =
          check === "browser"
            ? refreshedSourceStep(refreshed)
            : fullDiskAccessRecheckStep(refreshed);
        return $.evolve({
          step,
          ...(refreshed === undefined
            ? {}
            : {
                source: refreshed,
                sourceProfileDirectory: refreshedSourceProfileDirectory(
                  $.model.sourceProfileDirectory,
                  refreshed,
                ),
              }),
        }).emit(BrowserImportWizardEvents.RefreshedSources({ sources }));
      },
      PickedSourceProfile: ($, { directory }) => $.evolve({ sourceProfileDirectory: directory }),
      PickedTarget: ($, { target }) => $.evolve({ target, targetError: null }),
      PressedImport: ($) => runImport($, messagesFor($.reads.i18n.locale)),
      PressedRetry: ($) => runImport($, messagesFor($.reads.i18n.locale)),
      CompletedImport: ($, { step }) => $.evolve({ step }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { source, step } = model;
      const props = h.props;
      const closable = step.step !== "importing";
      const cancel = Button(h, {
        variant: "outline",
        onPress: BrowserImportWizardMessage.RequestedCloseDialog(),
      }).children(m(msg("Cancel")));
      const body = (dialog: Dialog.DialogParts) => {
        const header = (title: string, description: string) =>
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(title),
            Dialog.Description(h, dialog).children(description),
          );
        switch (step.step) {
          case "quit":
            return [
              header(
                m(msg("Quit {name} to import", { name: source.name })),
                m(
                  msg("{name} is open, so its cookies can’t be read yet. Quit it, then continue.", {
                    name: source.name,
                  }),
                ),
              ),
              Dialog.Footer(h).children(
                cancel,
                Button(h, { onPress: BrowserImportWizardMessage.PressedQuitBrowser() }).children(
                  m(msg("I’ve quit it")),
                ),
              ),
            ];
          case "fullDiskAccess": {
            const status = model.openingError
              ? m(msg("Could not open System Settings. Try Allow again."))
              : model.checkError
                ? m(msg("Could not check permissions. We'll try again automatically."))
                : null;
            return [
              header(
                m(msg("Let T3 Code read {name}’s cookies", { name: source.name })),
                m(
                  msg(
                    "To import cookies from {name}, T3 Code needs Full Disk Access. Turn it on in System Settings, then come back to finish the import. You can revoke it again once the import is done.",
                    { name: source.name },
                  ),
                ),
              ),
              Dialog.Panel(h).children(
                h.div.class("space-y-2").children(
                  h.div.class("flex items-center gap-3 rounded-lg border px-3 py-2").children(
                    LucideIcon(h, HardDrive, { size: 32 }).attr(
                      "class",
                      "size-8 shrink-0 text-muted-foreground",
                    ),
                    h.div.class("min-w-0 flex-1").children(
                      h.p.class("font-medium").children(m(msg("Full Disk Access"))),
                      h.p.class("text-xs text-muted-foreground").children(
                        m(
                          msg("Read {browser}''s cookies for this import.", {
                            browser: source.name,
                          }),
                        ),
                      ),
                    ),
                    model.fullDiskAccess
                      ? h.span
                          .attr("role", "status")
                          .class("flex items-center gap-1 text-xs text-success")
                          .children(
                            LucideIcon(h, CircleCheck, { size: 16 }),
                            m(msg("Allowed", { $context: "permission status" })),
                          )
                      : Button(h, {
                          size: "xs",
                          variant: "outline",
                          disabled: model.opening,
                          onPress: BrowserImportWizardMessage.PressedAllowFullDiskAccess(),
                        }).children(m(msg("Allow", { $context: "verb, grant a permission" }))),
                  ),
                ),
                status === null
                  ? null
                  : h.p
                      .attr("role", "status")
                      .class("mt-3 text-xs text-muted-foreground")
                      .children(status),
                model.fullDiskAccess
                  ? null
                  : h.p
                      .class("mt-3 text-xs text-muted-foreground")
                      .children(
                        step.checked === true
                          ? m(
                              msg(
                                "Access is still required. Quit and reopen T3 Code if you just allowed it, then retry the import.",
                              ),
                            )
                          : m(
                              msg(
                                "If access doesn't update after you allow it, quit and reopen T3 Code, then retry the import.",
                              ),
                            ),
                      ),
              ),
              Dialog.Footer(h).children(
                cancel,
                Button(h, {
                  disabled: !model.fullDiskAccess || model.opening,
                  onPress: BrowserImportWizardMessage.PressedContinue(),
                }).children(m(msg("Continue"))),
              ),
            ];
          }
          case "checking":
            return [
              header(
                m(msg("Checking {name}", { name: source.name })),
                step.check === "fullDiskAccess"
                  ? m(msg("Checking Full Disk Access."))
                  : m(msg("Checking whether the browser has closed.")),
              ),
              Busy(
                h,
                step.check === "fullDiskAccess" ? m(msg("Checking access…")) : m(msg("Checking…")),
              ),
            ];
          case "importing":
            return [
              header(m(msg("Importing cookies")), m(msg("This may take a moment."))),
              Busy(h, m(msg("Importing…"))),
            ];
          case "done": {
            const environment = props.destinationEnvironmentName;
            const { imported, skipped } = step;
            const title =
              imported > 0
                ? m(
                    msg(
                      "{count, plural, one {Imported {formatted} cookie} other {Imported {formatted} cookies}}",
                      { count: imported, formatted: imported.toLocaleString() },
                    ),
                  )
                : skipped > 0
                  ? m(
                      msg(
                        "{count, plural, one {Skipped {formatted} cookie} other {Skipped {formatted} cookies}}",
                        { count: skipped, formatted: skipped.toLocaleString() },
                      ),
                    )
                  : m(msg("No cookies found"));
            const description =
              imported > 0
                ? skipped > 0
                  ? m(
                      msg(
                        "{count, plural, one {Added to {target} for {environment}. {formatted} cookie skipped.} other {Added to {target} for {environment}. {formatted} cookies skipped.}}",
                        {
                          count: skipped,
                          formatted: skipped.toLocaleString(),
                          target: step.targetName,
                          environment,
                        },
                      ),
                    )
                  : m(
                      msg("Added to {target} for {environment}.", {
                        target: step.targetName,
                        environment,
                      }),
                    )
                : skipped > 0
                  ? m(msg("No cookies were imported for {environment}.", { environment }))
                  : m(msg("There were no cookies to import for {environment}.", { environment }));
            return [
              header(title, description),
              step.skippedDomains.length > 0
                ? Dialog.Panel(h).children(
                    h.p
                      .class("text-xs font-medium uppercase tracking-wide text-muted-foreground")
                      .children(
                        m(
                          msg("Skipped", { $context: "heading, cookie domains that were skipped" }),
                        ),
                      ),
                    h.p
                      .class("mt-1 text-sm text-foreground")
                      .children(formatSkippedDomains(step.skippedDomains, m)),
                  )
                : null,
              Dialog.Footer(h).children(
                Button(h, { onPress: BrowserImportWizardMessage.RequestedCloseDialog() }).children(
                  m(msg("Done")),
                ),
              ),
            ];
          }
          case "blocked":
            return [
              header(
                m(msg("Couldn’t import from {name}", { name: source.name })),
                step.message ?? browserImportFailureMessage(step.reason, m),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  onPress: BrowserImportWizardMessage.RequestedCloseDialog(),
                }).children(m(msg("Close"))),
                step.message === undefined && isRetryableReason(step.reason)
                  ? Button(h, { onPress: BrowserImportWizardMessage.PressedRetry() }).children(
                      m(msg("Try again")),
                    )
                  : null,
              ),
            ];
          case "configure": {
            const target = model.target;
            const targetMissing =
              target.kind === "existing" &&
              !props.targetProfiles.some((profile) => profile.id === target.profileId);
            const targetUncreatable = target.kind === "new" && !props.canCreateProfile;
            const feedback =
              model.targetError ??
              (targetMissing
                ? m(
                    msg(
                      "That profile is no longer available. Choose where to import these cookies.",
                    ),
                  )
                : targetUncreatable
                  ? m(
                      msg(
                        "You've reached the profile limit. Choose an existing profile to import into.",
                      ),
                    )
                  : null);
            const columnLabel = (label: string) =>
              h.p
                .class("text-xs font-medium uppercase tracking-wide text-muted-foreground")
                .children(label);
            return [
              header(
                m(msg("Import from {name}", { name: source.name })),
                m(
                  msg("Choose which cookies to import for {environment}.", {
                    environment: props.destinationEnvironmentName,
                  }),
                ),
              ),
              Dialog.Panel(h).children(
                h.div.class("flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4").children(
                  h.section.class("flex-1 space-y-2").children(
                    columnLabel(m(msg("From", { $context: "source browser profile" }))),
                    ...source.profiles.map((profile) =>
                      SelectableTile(h, {
                        key: `from:${profile.directory}`,
                        selected: model.sourceProfileDirectory === profile.directory,
                        title: profile.name,
                        subtitle: cookieCountLabel(profile.cookieCount, m),
                        onPress: BrowserImportWizardMessage.PickedSourceProfile({
                          directory: profile.directory,
                        }),
                      }),
                    ),
                  ),
                  h.div
                    .class("flex shrink-0 items-center justify-center text-muted-foreground")
                    .children(
                      LucideIcon(h, ArrowDown, { size: 16 }).attr("class", "size-4 sm:hidden"),
                      LucideIcon(h, ArrowRight, { size: 16 }).attr(
                        "class",
                        "hidden size-4 sm:block",
                      ),
                    ),
                  h.section.class("flex-1 space-y-2").children(
                    columnLabel(m(msg("Into", { $context: "destination profile" }))),
                    props.canCreateProfile
                      ? SelectableTile(h, {
                          key: "into:new",
                          selected: target.kind === "new",
                          title: m(msg("New profile")),
                          subtitle: m(msg("Created for these cookies")),
                          onPress: BrowserImportWizardMessage.PickedTarget({
                            target: { kind: "new" },
                          }),
                        })
                      : null,
                    ...props.targetProfiles.map((profile) =>
                      SelectableTile(h, {
                        key: `into:${profile.id}`,
                        selected: target.kind === "existing" && target.profileId === profile.id,
                        title: profile.name,
                        subtitle: m(msg("Existing profile")),
                        onPress: BrowserImportWizardMessage.PickedTarget({
                          target: { kind: "existing", profileId: profile.id },
                        }),
                      }),
                    ),
                  ),
                ),
                feedback === null
                  ? null
                  : h.p
                      .attr("role", "alert")
                      .class("mt-3 text-sm text-destructive")
                      .children(feedback),
              ),
              Dialog.Footer(h).children(
                cancel,
                Button(h, {
                  disabled:
                    model.sourceProfileDirectory === "" || targetMissing || targetUncreatable,
                  onPress: BrowserImportWizardMessage.PressedImport(),
                }).children(m(msg("Import", { $context: "verb" }))),
              ),
            ];
          }
        }
      };
      return Dialog.Root(h, {
        key: "browser-import-wizard",
        props: { open: true },
        onEmit: Dialog.events(h, {
          onClose: () => (closable ? BrowserImportWizardMessage.RequestedCloseDialog() : undefined),
        }),
        view: (dialog) =>
          Dialog.Content(h, dialog, { showClose: closable, resolve: m, children: body(dialog) }),
      });
    },
  })
  .pipe(
    Component.provide([
      ListBrowserImportSources.layer,
      ImportBrowserCookies.layer,
      OpenFullDiskAccessSettings.layer,
    ]),
  );
