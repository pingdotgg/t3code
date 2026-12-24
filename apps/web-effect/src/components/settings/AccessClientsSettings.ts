import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessColumns,
  accessFailureMessage,
  accessPlaceDetails,
  accessPlaceLabel,
  buildAccessClientRows,
  clientPageNote,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  deviceRevocationFailure,
  emptyAccessNote,
  hiddenAccessNote,
  offlineAccessNote,
  revokeDevice,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import { matrixState, matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, plural, part } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Bot, Globe, Monitor, Smartphone, Tablet } from "lucide";

import { AgentsAccessTag } from "../../domain/settings/AgentsModel.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";
import {
  AccessMember,
  GetAccessAcrossEnvironments,
  GetDeviceKey,
} from "../../queries/settings/GetAccessAcrossEnvironments.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import * as Stream from "effect/Stream";
import { Button, Dialog, LucideIcon, Settings, Spinner, Table } from "../../ui/index.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import { formatAccessTimestamp } from "./AgentsSettingsUi.ts";

/** The settings search target of the clients view. */
export const ALL_CLIENTS_SECTION_ID = "all-clients";

const CLIENT_ICONS = {
  desktop: Monitor,
  mobile: Smartphone,
  tablet: Tablet,
  bot: Bot,
  unknown: Globe,
} as const;

/** apps/web's AccessRevokeDialog step, with what its confirm runs. */
const RevokeStep = Schema.Struct({
  title: Schema.String,
  message: Schema.String,
  confirm: Schema.String,
  failed: Schema.Boolean,
  /** Closes the client's page once done, because nothing is left of it. */
  last: Schema.Boolean,
  run: Schema.Union([
    Schema.TaggedStruct("Device", {
      proofKey: Schema.String,
      name: Schema.String,
      targets: Schema.Array(EnvironmentId),
    }),
    Schema.TaggedStruct("Session", {
      environmentId: EnvironmentId,
      label: Schema.String,
      sessionId: AuthSessionId,
    }),
  ]),
});
type RevokeStep = typeof RevokeStep.Type;

/** What a revoke left to do: null once it all worked, else the failure to retry. */
const RevokeOutcome = Schema.NullOr(
  Schema.Struct({
    title: Schema.String,
    message: Schema.String,
    /** What is left to revoke, for a device. */
    targets: Schema.Array(EnvironmentId),
  }),
);

const environmentOf = (member: AccessMember, retrying: boolean): AccessEnvironment => ({
  ...member,
  failure: member.failure === null ? null : { error: member.failure },
  retrying,
  approvalRequired: member.approvalRequired ?? undefined,
});

class RevokeAccess extends Command.Service<RevokeAccess>()(
  "settings/AccessClientsSettings/RevokeAccess",
  {
    args: {
      run: RevokeStep.fields.run,
      members: Schema.Array(AccessMember),
      locale: Schema.String,
    },
    success: RevokeOutcome,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        SettingsAgentsApi.SettingsAgentsApi | EnvironmentServices.EnvironmentServices
      >();
      const inEnvironment = <A>(
        environmentId: EnvironmentId,
        use: (
          api: SettingsAgentsApi.SettingsAgentsApi["Service"],
        ) => Effect.Effect<A, SettingsAgentsApi.SettingsAgentsError>,
      ) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, use),
        ).pipe(Effect.provideContext(context));
      return ({ run, members, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const runPromiseExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const all = members.map((member) => environmentOf(member, false));
          const connected = new Set(
            Option.getOrElse(yield* Stream.runHead(environments.entries), () => [])
              .filter((entry) => entry.phase === "connected")
              .map((entry) => entry.environmentId),
          );
          if (run._tag === "Session") {
            const member = members.find((each) => each.environmentId === run.environmentId);
            const failed = (message: string) => ({
              title: m(msg("Could not revoke client access")),
              message,
              targets: [],
            });
            if (member?.canWrite !== true) {
              return failed(m(msg("This connection does not have permission to manage access.")));
            }
            const result = yield* Effect.result(
              inEnvironment(run.environmentId, (api) => api.revokeClientSession(run.sessionId)),
            );
            if (result._tag === "Success") return null;
            const error =
              result.failure._tag === "SettingsAgentsRequestError"
                ? result.failure.cause
                : result.failure;
            return failed(
              accessFailureMessage(error, run.label, m) ??
                m(msg("The action could not be completed. Try again.")),
            );
          }
          const revocation: DeviceRevocation = {
            proofKey: run.proofKey,
            name: run.name,
            targets: all.filter(({ environmentId }) => run.targets.includes(environmentId)),
            locked: [],
            unknown: [],
          };
          const outcome = yield* Effect.promise(() =>
            revokeDevice(revocation, revocation.targets, {
              isConnected: (environmentId) => connected.has(environmentId),
              canWrite: (environmentId) =>
                members.find((member) => member.environmentId === environmentId)?.canWrite === true,
              revoke: (environmentId, proofKey) =>
                runPromiseExit(
                  inEnvironment(environmentId, (api) => api.revokeConnectDevice(proofKey)),
                ).then((exit) =>
                  AsyncResult.fromExit(
                    Exit.mapError(exit, (error) =>
                      error._tag === "SettingsAgentsRequestError" ? error.cause : error,
                    ),
                  ),
                ),
            }),
          );
          const failure = deviceRevocationFailure(outcome, run.name, m);
          return failure === null
            ? null
            : {
                ...failure,
                targets: outcome.failed.map(({ environment }) => environment.environmentId),
              };
        });
    }),
  );
}

/** Asks the environments again; the read is shared, so every failed one is retried. */
class RetryAccess extends Command.Service<RetryAccess>()(
  "settings/AccessClientsSettings/RetryAccess",
  { invalidates: () => [AgentsAccessTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void));
}

export const AccessClientsEvents = UiSchema.TaggedEnum({
  /** A device waiting for approval: shown on its environment, where it can be approved. */
  OpenedRequest: { environmentId: EnvironmentId },
});

const AccessClientsMessage = UiSchema.TaggedEnum({
  PressedRow: { key: Schema.String, request: Schema.NullOr(EnvironmentId) },
  ClosedDetails: {},
  PressedRetry: {},
  PressedRevoke: { step: RevokeStep },
  ClosedRevoke: {},
  PressedConfirmRevoke: {},
  CompletedRevoke: { outcome: RevokeOutcome },
});
type Msg = typeof AccessClientsMessage.Type;
type H = Html.H<Msg>;

const AccessClientsModel = Schema.Struct({
  /** The client whose page is open. */
  open: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      /**
       * What its page showed before: an environment that stops answering keeps its place, because
       * the client may still have access there.
       */
      seen: Schema.Array(AccessMember),
      /** Its name, kept once it is revoked. */
      name: Schema.NullOr(Schema.String),
    }),
  ),
  step: Schema.NullOr(RevokeStep),
  busy: Schema.Boolean,
});

/** Each environment's last answer: a ready one replaces what was seen, one that isn't keeps it. */
const rememberAnswers = (
  seen: ReadonlyArray<AccessMember>,
  members: ReadonlyArray<AccessMember>,
): ReadonlyArray<AccessMember> =>
  members.map((member) => {
    const before = seen.find((each) => each.environmentId === member.environmentId);
    return member.read === "ready" || before === undefined ? member : before;
  });

/** Every client once, with where it can connect. The other view manages one environment. */
export const AccessClientsSettings = Html.component({
  name: "AccessClientsSettings",
  props: Schema.Struct({}),
  model: AccessClientsModel,
  message: AccessClientsMessage,
  events: AccessClientsEvents,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    access: { query: GetAccessAcrossEnvironments, args: () => ({ connected: [] }) },
    deviceKey: { query: GetDeviceKey, args: () => ({}) },
  },
  restore: (model) => ({ ...model, step: null, busy: false }),
})
  .make({
    init: () => ({ open: null, step: null, busy: false }),
    update: {
      PressedRow: ($, { key, request }) =>
        request !== null
          ? $.emit(AccessClientsEvents.OpenedRequest({ environmentId: request }))
          : $.evolve({
              open: {
                key,
                seen: Option.getOrElse(AsyncResult.value($.queries.access), () => []),
                name: null,
              },
            }),
      ClosedDetails: ($) => ($.model.step === null ? $.evolve({ open: null }) : $.model),
      PressedRetry: ($) => $.run(RetryAccess.make().pipe(Command.asNoop)),
      PressedRevoke: ($, { step }) => $.evolve({ step }),
      ClosedRevoke: ($) => ($.model.busy ? $.model : $.evolve({ step: null })),
      PressedConfirmRevoke: ($) => {
        const step = $.model.step;
        if (step === null || $.model.busy) return $.model;
        return $.evolve({ busy: true }).run(
          RevokeAccess.make({
            run: step.run,
            members: Option.getOrElse(AsyncResult.value($.queries.access), () => []),
            locale: $.reads.i18n.locale,
          }).pipe(Command.map((outcome) => AccessClientsMessage.CompletedRevoke({ outcome }))),
        );
      },
      CompletedRevoke: ($, { outcome }) => {
        const step = $.model.step;
        if (step === null) return $.evolve({ busy: false });
        if (outcome === null) {
          return $.evolve({
            busy: false,
            step: null,
            open: (open) => (step.last ? null : open),
          });
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          busy: false,
          step: {
            ...step,
            title: outcome.title,
            message: outcome.message,
            confirm: m(msg("Try again")),
            failed: true,
            run: step.run._tag === "Device" ? { ...step.run, targets: outcome.targets } : step.run,
          },
        });
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const members = Option.getOrElse(AsyncResult.value(h.queries.access), () => []);
      const retrying = h.queries.access.waiting;
      const environments = members.map((member) => environmentOf(member, retrying));
      const deviceKey = Option.getOrNull(AsyncResult.value(h.queries.deviceKey));
      const nowMs = appClockMs(h.reads.now);
      const rows = buildAccessClientRows(environments, deviceKey, nowMs, m);
      const columns = accessColumns(environments);
      const unread = environments.filter(({ failure }) => failure !== null);
      const emptyNote = rows.length > 0 ? null : emptyAccessNote(environments);
      const empty = emptyNote === null ? null : m(emptyNote);
      const notes = [offlineAccessNote(environments), hiddenAccessNote(environments)]
        .flatMap((note) => (note === null ? [] : [m(note)]))
        .filter((note) => note !== empty);
      const loading = AsyncResult.isInitial(h.queries.access);
      return h.div.class("contents").children(
        Settings.Section(h, {
          id: ALL_CLIENTS_SECTION_ID,
          title: m(msg("Clients")),
          description: m(
            msg(
              "Every device and browser that can connect, and when each environment last saw it.",
            ),
          ),
          children: [
            ...unread.map(({ environmentId, label, failure }) =>
              Settings.Row(h, {
                title: label,
                description: m(msg("Couldn't check who has access")),
                status: h.span
                  .class("block text-destructive")
                  .children(
                    typeof failure?.error === "string"
                      ? failure.error
                      : m(msg("The environment request failed.")),
                  ),
                control: Button(h, {
                  size: "xs",
                  variant: "outline",
                  disabled: retrying,
                  onPress: AccessClientsMessage.PressedRetry(),
                }).children(retrying ? m(msg("Checking…")) : m(msg("Try again"))),
              }).key(environmentId),
            ),
            loading
              ? h.p
                  .class("px-3 py-3 text-xs text-muted-foreground sm:px-4")
                  .children(m(msg("Checking…")))
              : rows.length > 0
                ? ClientsTable(h, rows, columns, m)
                : empty === null
                  ? null
                  : h.p
                      .class("px-3 py-3 text-xs text-muted-foreground sm:px-4")
                      .attr("dir", textDirection(empty))
                      .children(empty),
          ],
        }),
        notes.length > 0
          ? h.div
              .class("-mt-3.5 space-y-1 px-3 text-xs text-muted-foreground sm:px-4")
              .children(
                notes.map((note) => h.p.key(note).attr("dir", textDirection(note)).children(note)),
              )
          : null,
        model.open === null
          ? null
          : ClientDetails(h, model, model.open, environments, rows, deviceKey, nowMs, m),
        model.step === null ? null : RevokeDialog(h, model.step, model.busy, m),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAccessAcrossEnvironments.layer,
      GetDeviceKey.layer,
      RevokeAccess.layer,
      RetryAccess.layer,
    ]),
  );

const ClientsTable = (
  h: H,
  rows: ReadonlyArray<AccessClientRow>,
  environments: ReadonlyArray<AccessEnvironment>,
  m: Messages,
) => {
  const groups = [
    { title: m(msg("Devices")), rows: rows.filter(({ kind }) => kind !== "sessions") },
    { title: m(msg("Other clients")), rows: rows.filter(({ kind }) => kind === "sessions") },
  ].filter((group) => group.rows.length > 0);
  return h.div
    .class(
      "overflow-hidden rounded-[inherit] [--table-min-width:calc(10rem+var(--environments)*8rem)] sm:[--table-min-width:calc(18rem+var(--environments)*8rem)]",
    )
    .attr("style", `--environments: ${environments.length}`)
    .children(
      Table.Root(h)
        .class("table-fixed min-w-(--table-min-width)")
        .attr("aria-label", m(msg("Clients on every environment")))
        .children(
          h.colgroup.children(
            h.col.class("w-40 sm:w-72"),
            ...environments.map(({ environmentId }) => h.col.key(environmentId)),
          ),
          Table.Header(h).children(
            h.tr.children(
              StickyCell(h, true).children(
                h.div.class("relative z-10 px-3 py-2 sm:px-4").children(m(msg("Client"))),
              ),
              ...environments.map((environment) =>
                Table.Head(h)
                  .key(environment.environmentId)
                  .attr("scope", "col")
                  .attr("title", environment.label)
                  .children(
                    h.span.class("flex min-w-0 items-center gap-1.5").children(
                      h.span
                        .class("shrink-0 text-muted-foreground")
                        .attr("aria-hidden", "true")
                        .children(MachineIcon(h, environment.machine, 14)),
                      h.span
                        .class("min-w-0 truncate")
                        .attr("dir", textDirection(environment.label))
                        .children(environment.label),
                    ),
                  ),
              ),
            ),
          ),
          ...groups.map((group, index) =>
            Table.Body(h)
              .key(group.title)
              .attr("data-broadcast-private", "")
              .children(
                groups.length > 1
                  ? h.tr
                      .class(index > 0 ? "border-b border-t bg-muted/20" : "border-b bg-muted/20")
                      .children(
                        h.th
                          .attr("scope", "rowgroup")
                          .attr("colspan", String(environments.length + 1))
                          .class("py-1.5 text-left font-medium text-muted-foreground")
                          .children(
                            h.span.class("sticky left-0 px-3 sm:px-4").children(group.title),
                          ),
                      )
                  : null,
                ...group.rows.map((row) => {
                  const request =
                    row.kind === "request"
                      ? (row.places[0]?.environment.environmentId ?? null)
                      : null;
                  const press = AccessClientsMessage.PressedRow({ key: row.key, request });
                  // The name's button is what keyboards and screen readers use; its click lands here.
                  return Table.Row(h)
                    .key(row.key)
                    .class("group/row cursor-pointer")
                    .on("click", () => press)
                    .children(
                      StickyCell(h, false).children(
                        h.div.class("relative z-10 px-3 py-2 sm:px-4").children(ClientName(h, row)),
                      ),
                      ...environments.map((environment) =>
                        Table.Cell(h)
                          .key(environment.environmentId)
                          .children(AccessState(h, row, environment, m)),
                      ),
                    );
                }),
              ),
          ),
        ),
    );
};

/** Stays put while the environments scroll under it, so it paints the card's own background. */
const StickyCell = (h: H, header: boolean) =>
  (header ? h.th.attr("scope", "col") : h.td).class(
    "sticky left-0 z-10 h-10 bg-background p-0 text-left align-middle font-medium text-foreground before:absolute before:inset-0 before:bg-card/40 after:absolute after:inset-0 group-hover/row:after:bg-muted/50",
  );

const ClientName = (h: H, row: AccessClientRow) =>
  h.span.class("flex min-w-0 items-center gap-2.5").children(
    h.span
      .class("shrink-0 text-muted-foreground")
      .attr("aria-hidden", "true")
      .children(LucideIcon(h, CLIENT_ICONS[row.deviceType], { size: 16 })),
    h.span.class("min-w-0 flex-1").children(
      h.button
        .attr("type", "button")
        .attr("aria-haspopup", row.kind === "request" ? undefined : "dialog")
        .class(
          "-mx-1 block max-w-full cursor-pointer truncate rounded-sm px-1 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        )
        .attr("dir", textDirection(row.name))
        .children(row.name),
      row.detail === undefined
        ? null
        : h.span
            .class(
              row.detailTone === "warning"
                ? "block truncate font-normal text-warning-foreground"
                : "block truncate font-normal text-muted-foreground",
            )
            .children(row.detail),
    ),
  );

const AccessState = (h: H, row: AccessClientRow, environment: AccessEnvironment, m: Messages) => {
  const state = matrixState(row, environment);
  const label = m(matrixStateLabel(state));
  if (state.kind === "none") {
    return h.span
      .class("text-muted-foreground/60")
      .children(
        h.span.attr("aria-hidden", "true").children("–"),
        h.span.class("sr-only").children(label),
      );
  }
  if (state.kind === "time" && state.now) {
    return h.span
      .class("inline-flex items-center gap-1.5 font-medium")
      .children(
        h.span.attr("aria-hidden", "true").class("size-1.5 rounded-full bg-success"),
        label,
      );
  }
  return h.span
    .class(state.kind === "waiting" ? "text-warning-foreground" : "text-muted-foreground")
    .children(label);
};

const ClientDetails = (
  h: H,
  model: typeof AccessClientsModel.Type,
  open: NonNullable<typeof AccessClientsModel.Type.open>,
  environments: ReadonlyArray<AccessEnvironment>,
  rows: ReadonlyArray<AccessClientRow>,
  deviceKey: string | null,
  nowMs: number,
  m: Messages,
) => {
  const listed = rows.find(({ key }) => key === open.key);
  const seenEnvironments = rememberAnswers(
    open.seen,
    environments.map((environment) => ({
      ...environment,
      failure: environment.failure === null ? null : String(environment.failure.error),
      approvalRequired: environment.approvalRequired ?? null,
    })),
  ).map((member) => environmentOf(member, false));
  const seen = buildAccessClientRows(seenEnvironments, deviceKey, nowMs, m).find(
    ({ key }) => key === open.key,
  );
  const row = withUnansweredPlaces(listed, seen, environments);
  const name = row?.name ?? open.name ?? seen?.name ?? null;
  return Dialog.Root(h, {
    key: "access-client",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessClientsMessage.ClosedDetails() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children:
          row === undefined
            ? [
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog)
                    .attr("dir", name === null ? undefined : textDirection(name))
                    .children(name ?? m(msg("Client"))),
                  Dialog.Description(h, dialog).children(
                    m(msg("This client isn't listed by any connected environment.")),
                  ),
                ),
              ]
            : ClientPage(h, dialog, model, row, environments, deviceKey, nowMs, m),
      }),
  });
};

const ClientPage = (
  h: H,
  dialog: Parameters<Parameters<typeof Dialog.Root>[1]["view"]>[0],
  _model: typeof AccessClientsModel.Type,
  row: AccessClientRow,
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
  nowMs: number,
  m: Messages,
) => {
  const revocation = deviceRevocation(row, environments, deviceKey);
  const note = clientPageNote(row, revocation, m);
  const deviceStep = (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    return AccessClientsMessage.PressedRevoke({
      step: {
        ...deviceRevocationCopy(confirmed, row, m),
        failed: false,
        last: targets.length === row.places.length,
        run: {
          _tag: "Device",
          proofKey: device.proofKey,
          name: device.name,
          targets: targets.map(({ environmentId }) => environmentId),
        },
      },
    });
  };
  const sessionStep = (place: AccessPlace) =>
    AccessClientsMessage.PressedRevoke({
      step: {
        ...sessionRevocationCopy(place, row.places.length - 1, deviceKey, formatAccessTimestamp, m),
        confirm: m(msg("Revoke")),
        failed: false,
        last: row.places.length === 1,
        run: {
          _tag: "Session",
          environmentId: place.environment.environmentId,
          label: place.environment.label,
          sessionId: place.sessions[0]!.sessionId,
        },
      },
    });
  return [
    Dialog.Header(h).children(
      Dialog.Title(h, dialog).attr("dir", textDirection(row.name)).children(row.name),
      Dialog.Description(h, dialog).children(
        row.kind === "sessions" && row.places.length > 1
          ? m(msg("Separate sessions with the same name"))
          : m(msg("What each environment says about this client")),
      ),
    ),
    Dialog.Panel(h).children(
      h.div
        .attr("data-broadcast-private", "")
        .class(
          "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50",
        )
        .children(
          row.places.map((place) => {
            const { environment, sessions } = place;
            const revoke =
              row.kind === "sessions"
                ? environment.canWrite && environment.read === "ready"
                  ? sessionStep(place)
                  : null
                : revocation?.targets.includes(environment)
                  ? deviceStep({ ...revocation, locked: [], unknown: [] }, [environment])
                  : null;
            return PlaceRow(
              h,
              environment,
              accessPlaceDetails(place, row.kind, formatAccessTimestamp, m),
              accessPlaceLabel(place, nowMs, m),
              revoke,
              m,
            ).key(sessions[0]?.sessionId ?? environment.environmentId);
          }),
        ),
      note === null
        ? null
        : h.p
            .class("mt-3 px-3 text-xs whitespace-pre-line text-muted-foreground sm:px-4")
            .attr("dir", textDirection(note))
            .children(note),
    ),
    revocation !== null && revocation.targets.length > 1
      ? Dialog.Footer(h).children(
          Button(h, {
            variant: "destructive-outline",
            onPress: deviceStep(revocation, revocation.targets),
          }).children(
            m(
              msg`${plural(
                { count: revocation.targets.length },
                {
                  other: part`Revoke on ${{ count: revocation.targets.length }} environments`,
                },
              )}`,
            ),
          ),
        )
      : null,
  ];
};

const PlaceRow = (
  h: H,
  environment: AccessEnvironment,
  details: string,
  state: string,
  onRevoke: Msg | null,
  m: Messages,
) =>
  h.div.class("flex items-center gap-3 px-3 py-3 sm:px-4").children(
    h.span
      .class("shrink-0 text-muted-foreground")
      .attr("aria-hidden", "true")
      .children(MachineIcon(h, environment.machine, 16)),
    h.div
      .class("min-w-0 flex-1")
      .children(
        h.p
          .class("truncate text-sm font-medium")
          .attr("dir", textDirection(environment.label))
          .children(environment.label),
        h.p
          .class("wrap-anywhere text-xs text-muted-foreground")
          .attr("dir", textDirection(details))
          .children(details),
      ),
    h.span.class("shrink-0 text-xs text-muted-foreground").children(state),
    onRevoke === null
      ? null
      : Button(h, { size: "xs", variant: "destructive-outline", onPress: onRevoke })
          .attr("aria-label", m(msg`Revoke on ${{ environment: environment.label }}`))
          .children(m(msg("Revoke"))),
  );

/** apps/web's AccessRevokeDialog: asks first, and stays open to try again what failed. */
const RevokeDialog = (h: H, step: RevokeStep, busy: boolean, m: Messages) =>
  Dialog.AlertRoot(h, {
    key: "access-revoke",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessClientsMessage.ClosedRevoke() }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).attr("dir", textDirection(step.title)).children(step.title),
            Dialog.Description(h, dialog).children(
              h.span
                .class("block whitespace-pre-line")
                .attr("dir", textDirection(step.message))
                .children(step.message),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: busy,
              onPress: AccessClientsMessage.ClosedRevoke(),
            }).children(step.failed ? m(msg("Close")) : m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              disabled: busy,
              onPress: AccessClientsMessage.PressedConfirmRevoke(),
            }).children(busy ? Spinner(h, { resolve: m }) : null, step.confirm),
          ),
        ],
      }),
  });
