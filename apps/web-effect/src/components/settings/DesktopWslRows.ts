import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type DesktopWslState, DesktopWslStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { Button, Dialog, NativeSelect, Settings, Spinner, Switch } from "../../ui/index.ts";
import * as Toast from "../../ui/Toast.ts";

// apps/web's WSL rows on the Access page (Windows): run a WSL distro's backend beside this app's
// own, or instead of it. Each change restarts a backend, so it asks first. Shown only once the
// desktop reports WSL available, or a WSL preference that needs clearing.

const WSL_OFF = "backend:wsl-off";
const DEFAULT_WSL = "backend:default-wsl";

const PendingChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("disable"), wasWslOnly: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("distro"), nextDistro: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("enable"), nextDistro: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("wsl-only"), nextValue: Schema.Boolean }),
]);
type PendingChange = typeof PendingChange.Type;

const Apply = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("disable"), wasWslOnly: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("distro"), nextDistro: Schema.NullOr(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("enable"),
    mode: Schema.Literals(["both", "wsl-only"]),
    nextDistro: Schema.NullOr(Schema.String),
    persistedDistro: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("wsl-only"), nextValue: Schema.Boolean }),
]);

const DesktopWslRowsMessage = UiSchema.TaggedEnum({
  ReceivedState: { state: DesktopWslStateSchema },
  FailedLoad: { error: Schema.String },
  PressedRetry: {},
  PickedMode: { value: Schema.String },
  ToggledWslOnly: { enabled: Schema.Boolean },
  PressedConfirm: {},
  PressedEnable: { mode: Schema.Literals(["both", "wsl-only"]) },
  PressedCancel: {},
  Applied: { state: Schema.NullOr(DesktopWslStateSchema) },
  FailedApply: { error: Schema.String },
});
type Msg = typeof DesktopWslRowsMessage.Type;

const errorText = (error: DesktopHost.DesktopHostError, m: MFunctionType, fallback: string) =>
  (error._tag === "DesktopHostCallError" ? thrownErrorMessage(error.cause, m) : null) ?? fallback;

class LoadWslState extends Command.Service<LoadWslState>()("desktop-wsl/LoadWslState", {
  args: { locale: Schema.String },
  success: DesktopWslRowsMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale }) =>
        host.wsl.getState.pipe(
          Effect.match({
            onSuccess: (state): Msg => DesktopWslRowsMessage.ReceivedState({ state }),
            onFailure: (error): Msg => {
              const m = messagesFor(locale);
              return DesktopWslRowsMessage.FailedLoad({
                error: errorText(error, m, m(msg("Failed to load WSL state."))),
              });
            },
          }),
        );
    }),
  );
}

/** Applies one change, then rereads the state as apps/web does after every change. */
class ApplyWslChange extends Command.Service<ApplyWslChange>()("desktop-wsl/ApplyWslChange", {
  args: { change: Apply, locale: Schema.String },
  success: DesktopWslRowsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ change, locale }) =>
        Effect.gen(function* () {
          switch (change.kind) {
            case "disable": {
              yield* host.wsl.setBackendEnabled(false);
              if (change.wasWslOnly) yield* host.wsl.setOnly(false);
              break;
            }
            case "distro":
              yield* host.wsl.setDistro(change.nextDistro);
              break;
            case "enable": {
              // Stage preferences first; only the final call relaunches WSL with all of them.
              yield* host.wsl.setOnly(change.mode === "wsl-only");
              if (change.persistedDistro !== change.nextDistro) {
                yield* host.wsl.setDistro(change.nextDistro);
              }
              yield* host.wsl.setBackendEnabled(true);
              break;
            }
            case "wsl-only":
              yield* host.wsl.setOnly(change.nextValue);
              break;
          }
          const state = yield* host.wsl.getState.pipe(Effect.orElseSucceed(() => null));
          return DesktopWslRowsMessage.Applied({ state });
        }).pipe(
          Effect.catch((error) => {
            const m = messagesFor(locale);
            return Effect.succeed(
              DesktopWslRowsMessage.FailedApply({
                error: errorText(error, m, m(msg("Failed to update WSL backend."))),
              }),
            );
          }),
        );
    }),
  );
}

const defaultDistroOf = (state: DesktopWslState) =>
  state.distros.find((distro) => distro.isDefault)?.name ?? null;

/** The question picking `value` asks, or null when nothing changes. Every change restarts a
 * backend and may drop a WSL registration, so each one asks. */
function pickMode(state: DesktopWslState, value: string): PendingChange | null {
  if (value === WSL_OFF) {
    // Unavailable WSL can remain wslOnly while disabled; switching to Windows must clear both.
    if (!state.enabled && !state.wslOnly) return null;
    return { kind: "disable", wasWslOnly: state.wslOnly };
  }
  const nextDistro = value === DEFAULT_WSL ? null : value;
  if (!state.enabled) return { kind: "enable", nextDistro };
  const defaultDistro = defaultDistroOf(state);
  if ((state.distro ?? defaultDistro) === (nextDistro ?? defaultDistro)) return null;
  return { kind: "distro", nextDistro };
}

function confirmCopy(change: PendingChange, m: MFunctionType) {
  switch (change.kind) {
    case "disable":
      return change.wasWslOnly
        ? {
            title: m(msg("Turn off WSL and switch back to Windows?")),
            description: m(
              msg(
                "T3 Code will restart on the Windows backend. Threads and projects opened against WSL stay safe inside the distro and become available again when you re-enable WSL.",
              ),
            ),
            confirm: m(msg("Switch to Windows")),
            destructive: true,
          }
        : {
            title: m(msg("Disable WSL backend?")),
            description: m(
              msg(
                "The WSL backend will stop. Threads and projects opened against WSL stay safe inside the distro, but they'll be unavailable in T3 Code until you re-enable WSL.",
              ),
            ),
            confirm: m(msg("Disable WSL")),
            destructive: true,
          };
    case "distro":
      return {
        title: m(msg("Switch WSL distro?")),
        description: m(
          msg(
            "T3 Code will restart the WSL backend on the new distro. Sessions still running on the current distro will be interrupted.",
          ),
        ),
        confirm: m(msg("Switch distro")),
        destructive: false,
      };
    case "enable":
      return {
        title: m(msg("Start the WSL backend")),
        description: m(
          msg(
            "Run the WSL backend alongside the Windows one, or stop the Windows backend and use only WSL? You can change this later from Settings.",
          ),
        ),
        confirm: m(msg("Run both backends")),
        destructive: false,
      };
    case "wsl-only":
      return change.nextValue
        ? {
            title: m(msg("Run only the WSL backend?")),
            description: m(
              msg(
                "T3 Code will restart and start only the WSL backend. Your Windows-side projects won't be accessible until you turn this off again.",
              ),
            ),
            confirm: m(msg("Restart and enable")),
            destructive: true,
          }
        : {
            title: m(msg("Re-enable the Windows backend?")),
            description: m(
              msg("T3 Code will restart and bring the Windows backend back up alongside WSL."),
            ),
            confirm: m(msg("Restart and disable")),
            destructive: false,
          };
  }
}

export const DesktopWslRows = Html.component({
  name: "DesktopWslRows",
  model: Schema.Struct({
    state: Schema.NullOr(DesktopWslStateSchema),
    loadError: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    loading: Schema.Boolean,
    busy: Schema.Boolean,
    pending: Schema.NullOr(PendingChange),
  }),
  message: DesktopWslRowsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      state: null,
      loadError: null,
      error: null,
      loading: true,
      busy: false,
      pending: null,
    }),
    subscriptions: () => [
      Subscription.make(
        "desktop-wsl-state",
        Stream.fromEffect(
          Effect.flatMap(DesktopHost.DesktopHost, (host) => host.wsl.getState).pipe(
            Effect.match({
              onSuccess: (state): Msg => DesktopWslRowsMessage.ReceivedState({ state }),
              onFailure: (error): Msg => DesktopWslRowsMessage.FailedLoad({ error: error.message }),
            }),
          ),
        ),
      ),
    ],
    update: {
      ReceivedState: ($, { state }) => $.evolve({ state, loadError: null, loading: false }),
      FailedLoad: ($, { error }) => $.evolve({ loadError: error, loading: false }),
      PressedRetry: ($) =>
        $.model.loading
          ? $.model
          : $.evolve({ loading: true, error: null }).run(
              LoadWslState.make({ locale: $.reads.i18n.locale }),
            ),
      PickedMode: ($, { value }) => {
        const { state, busy } = $.model;
        if (state === null || busy) return $.model;
        const pending = pickMode(state, value);
        return pending === null ? $.model : $.evolve({ pending });
      },
      ToggledWslOnly: ($, { enabled }) =>
        $.model.state === null || $.model.state.wslOnly === enabled || $.model.busy
          ? $.model
          : $.evolve({ pending: { kind: "wsl-only", nextValue: enabled } }),
      PressedConfirm: ($) => {
        const pending = $.model.pending;
        if (pending === null || pending.kind === "enable" || $.model.busy) return $.model;
        return $.evolve({ busy: true, error: null }).run(
          ApplyWslChange.make({ change: pending, locale: $.reads.i18n.locale }),
        );
      },
      PressedEnable: ($, { mode }) => {
        const pending = $.model.pending;
        if (pending === null || pending.kind !== "enable" || $.model.busy) return $.model;
        return $.evolve({ busy: true, error: null }).run(
          ApplyWslChange.make({
            change: {
              kind: "enable",
              mode,
              nextDistro: pending.nextDistro,
              persistedDistro: $.model.state?.distro ?? null,
            },
            locale: $.reads.i18n.locale,
          }),
        );
      },
      PressedCancel: ($) => ($.model.busy ? $.model : $.evolve({ pending: null })),
      Applied: ($, { state }) =>
        $.evolve({ busy: false, pending: null, state: (current) => state ?? current }),
      FailedApply: ($, { error }) =>
        $.evolve({ busy: false, pending: null, error })
          .run(LoadWslState.make({ locale: $.reads.i18n.locale }))
          .send(
            Toast.Owner,
            Toast.add({
              id: "desktop-wsl",
              variant: "error",
              title: messagesFor($.reads.i18n.locale)(msg("Could not change WSL backend")),
              description: error,
            }),
          ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { state, busy } = model;
      const errorStatus = (error: string | null) =>
        error === null ? undefined : h.span.class("block text-destructive").children(error);
      if (state === null) {
        if (model.loadError === null) return h.div.class("contents");
        return h.div.class("contents").children(
          Settings.Row(h, {
            id: "wsl-backend",
            title: m(msg("WSL backend")),
            description: m(msg("Couldn't load the WSL backend state.")),
            status: errorStatus(model.loadError),
            control: Button(h, {
              size: "sm",
              variant: "outline",
              disabled: model.loading,
              onPress: DesktopWslRowsMessage.PressedRetry(),
            }).children(model.loading ? m(msg("Retrying…")) : m(msg("Retry"))),
          }),
        );
      }
      if (!state.available && !state.enabled && !state.wslOnly) return h.div.class("contents");

      const dialog =
        model.pending === null
          ? null
          : (() => {
              const pending = model.pending;
              const copy = confirmCopy(pending, m);
              const label = (text: string) =>
                busy
                  ? h.span
                      .class("inline-flex items-center gap-2")
                      .children(Spinner(h, { size: 14, resolve: m }), m(msg("Applying…")))
                  : text;
              return Dialog.AlertRoot(h, {
                key: "desktop-wsl-confirm",
                props: { open: true },
                onEmit: Dialog.events(h, { onClose: () => DesktopWslRowsMessage.PressedCancel() }),
                view: (parts) =>
                  Dialog.AlertContent(h, parts, {
                    children: [
                      Dialog.Header(h).children(
                        Dialog.Title(h, parts).children(copy.title),
                        Dialog.Description(h, parts).children(copy.description),
                      ),
                      Dialog.Footer(h).children(
                        Button(h, {
                          variant: "outline",
                          disabled: busy,
                          onPress: DesktopWslRowsMessage.PressedCancel(),
                        }).children(m(msg("Cancel"))),
                        pending.kind === "enable"
                          ? Button(h, {
                              variant: "outline",
                              disabled: busy,
                              onPress: DesktopWslRowsMessage.PressedEnable({ mode: "wsl-only" }),
                            }).children(label(m(msg("Use only WSL"))))
                          : null,
                        Button(h, {
                          variant: copy.destructive ? "destructive" : "default",
                          disabled: busy,
                          onPress:
                            pending.kind === "enable"
                              ? DesktopWslRowsMessage.PressedEnable({ mode: "both" })
                              : DesktopWslRowsMessage.PressedConfirm(),
                        }).children(label(copy.confirm)),
                      ),
                    ],
                  }),
              });
            })();

      if (!state.available) {
        return h.div.class("contents").children(
          Settings.Row(h, {
            id: "wsl-backend",
            title: m(msg("WSL backend")),
            description: m(
              msg(
                "WSL is unavailable, so Windows is running instead. Turn WSL off to clear this preference.",
              ),
            ),
            status: errorStatus(model.error),
            control: Button(h, {
              size: "sm",
              variant: "outline",
              disabled: busy,
              onPress: DesktopWslRowsMessage.PickedMode({ value: WSL_OFF }),
            }).children(m(msg("Switch to Windows"))),
          }),
          dialog,
        );
      }

      const defaultDistro = defaultDistroOf(state);
      const value = !state.enabled ? WSL_OFF : (state.distro ?? defaultDistro ?? DEFAULT_WSL);
      const off = m(msg("Off", { $context: "WSL backend is off" }));
      const options = [
        { value: WSL_OFF, label: off },
        ...(state.distros.length === 0
          ? [{ value: DEFAULT_WSL, label: m(msg("Default distro")) }]
          : state.distros.map((distro) => ({
              value: distro.name,
              label: distro.isDefault ? `${distro.name} ${m(msg("(default)"))}` : distro.name,
            }))),
      ];
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "wsl-backend",
          title: m(msg("WSL backend")),
          description: m(
            msg(
              "Run the selected WSL distro alongside Windows. Projects remain on their current filesystem.",
            ),
          ),
          status:
            model.error !== null
              ? errorStatus(model.error)
              : state.preflightError !== null
                ? errorStatus(
                    m(
                      msg("WSL backend couldn't start: {error}", {
                        error: state.preflightError,
                      }),
                    ),
                  )
                : undefined,
          control: NativeSelect(h, {
            label: m(msg("WSL backend")),
            value,
            size: "sm",
            width: "w-full sm:w-56",
            disabled: busy,
            options,
            onChange: (picked) => DesktopWslRowsMessage.PickedMode({ value: picked }),
          }),
        }),
        state.enabled
          ? h.div.class("bg-muted/20 pl-4 sm:pl-4").children(
              Settings.Row(h, {
                title: m(msg("WSL only")),
                description: m(
                  msg("Run only the WSL backend. T3 Code restarts when this changes."),
                ),
                control: Switch(h, {
                  checked: state.wslOnly,
                  disabled: busy,
                  label: m(msg("Run WSL only")),
                  onCheckedChange: (enabled) => DesktopWslRowsMessage.ToggledWslOnly({ enabled }),
                }),
              }),
            )
          : null,
        dialog,
      );
    },
  })
  .pipe(Component.provide([ApplyWslChange.layer, LoadWslState.layer]));
