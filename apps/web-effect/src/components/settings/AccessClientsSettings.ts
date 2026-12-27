import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  accessColumns,
  accessPlaceDetails,
  accessPlaceLabel,
  buildAccessClientRows,
  clientPageNote,
  type DeviceRevocation,
  deviceRevocation,
  deviceRevocationCopy,
  emptyAccessNote,
  accessFailureMessage,
  hiddenAccessNote,
  offlineAccessNote,
  openLinkLeft,
  pairingLinksDeniedNote,
  otherClientsRevocationCopy,
  otherClientsTargets,
  sessionRevocationCopy,
  withUnansweredPlaces,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { matrixState, matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import {
  isConnectClientSession,
  revokesConnectDevices,
} from "@t3tools/client-runtime/environment-access";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, plural, part } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Bot, Globe, Link, Monitor, Plug, Plus, Smartphone, Tablet } from "lucide";

import { AgentsAccessTag } from "../../domain/settings/AgentsModel.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import {
  AccessMember,
  GetAccessAcrossEnvironments,
  GetDeviceKey,
} from "../../queries/settings/GetAccessAcrossEnvironments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { Button, Dialog, LucideIcon, Menu, Settings, Table, Toast } from "../../ui/index.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import { AccessRevokeDialog, RevokeStep } from "./AccessRevokeDialog.ts";
import { formatAccessTimestamp } from "./AgentsSettingsUi.ts";

/** The settings search target of the clients view. */
export const ALL_CLIENTS_SECTION_ID = "all-clients";
/** Opens an environment's page with the dialog for a new pairing link. */
export const CREATE_LINK_TARGET = "create-pairing-link";

const CLIENT_ICONS = {
  desktop: Monitor,
  mobile: Smartphone,
  tablet: Tablet,
  bot: Bot,
  unknown: Globe,
} as const;

const environmentOf = (member: AccessMember, retrying: boolean): AccessEnvironment => ({
  ...member,
  failure: member.failure === null ? null : { error: member.failure },
  retrying,
  approvalRequired: member.approvalRequired ?? undefined,
});

/** Asks the environments again; the read is shared, so every failed one is retried. */
class RetryAccess extends Command.Service<RetryAccess>()(
  "settings/AccessClientsSettings/RetryAccess",
  { invalidates: () => [AgentsAccessTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void));
}

/** Revokes a pairing link on the environment that made it. */
class RevokePairingLink extends Command.Service<RevokePairingLink>()(
  "settings/AccessClientsSettings/RevokePairingLink",
  {
    args: { environmentId: EnvironmentId, id: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        SettingsAgentsApi.SettingsAgentsApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId, id }) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.revokePairingLink(id)),
        ).pipe(Effect.provideContext(context));
    }),
  );
}

export const AccessClientsEvents = UiSchema.TaggedEnum({
  /** A device waiting for approval: shown on its environment, where it can be approved. */
  OpenedRequest: { environmentId: EnvironmentId },
  /** A new pairing link for this environment: its own page opens with the dialog for one. */
  PressedCreateLink: { environmentId: EnvironmentId },
  /** One environment's page: its "Use in another app (MCP)". */
  PressedUseInAnotherApp: {},
  /** One environment's page shares its own links, with the codes only it was given. */
  OpenedLink: { linkId: Schema.String },
});

const AccessClientsMessage = UiSchema.TaggedEnum({
  PressedRow: {
    key: Schema.String,
    request: Schema.NullOr(EnvironmentId),
    link: Schema.NullOr(Schema.String),
  },
  ClosedDetails: {},
  PressedRetry: {},
  PressedRevoke: { step: RevokeStep, last: Schema.Boolean },
  ClosedRevoke: {},
  Revoked: {},
  OpenedCreateMenu: {},
  ClosedCreateMenu: {},
  PickedCreateLink: { environmentId: EnvironmentId },
  PressedUseInAnotherApp: {},
  PressedRevokeLink: { environmentId: EnvironmentId, id: Schema.String, label: Schema.String },
  CompletedRevokeLink: { error: Schema.NullOr(Schema.String) },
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
  revoke: Schema.NullOr(
    Schema.Struct({
      step: RevokeStep,
      /** Closes the client's page once done, because nothing is left of it. */
      last: Schema.Boolean,
    }),
  ),
  /** The "Create link" menu, which asks which environment the link is for. */
  createMenuOpen: Schema.Boolean,
  /** The pairing link being revoked from its page. */
  revokingLink: Schema.NullOr(Schema.String),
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
  props: Schema.Struct({
    /** One environment's own Clients, or null for every client across them. */
    environmentId: Schema.NullOr(EnvironmentId),
  }),
  model: AccessClientsModel,
  message: AccessClientsMessage,
  events: AccessClientsEvents,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    access: { query: GetAccessAcrossEnvironments, args: () => ({ connected: [] }) },
    deviceKey: { query: GetDeviceKey, args: () => ({}) },
    client: { query: LiveClientSettings, args: () => ({}), restore: false },
  },
  restore: (model) => ({ ...model, revoke: null, createMenuOpen: false, revokingLink: null }),
})
  .make({
    init: () => ({ open: null, revoke: null, createMenuOpen: false, revokingLink: null }),
    update: {
      PressedRow: ($, { key, request, link }) =>
        request !== null
          ? $.emit(AccessClientsEvents.OpenedRequest({ environmentId: request }))
          : link !== null && $.props.environmentId !== null
            ? $.emit(AccessClientsEvents.OpenedLink({ linkId: link }))
            : $.evolve({
                open: {
                  key,
                  seen: Option.getOrElse(AsyncResult.value($.queries.access), () => []),
                  name: null,
                },
              }),
      ClosedDetails: ($) => ($.model.revoke === null ? $.evolve({ open: null }) : $.model),
      PressedRetry: ($) => $.run(RetryAccess.make().pipe(Command.asNoop)),
      PressedRevoke: ($, { step, last }) => $.evolve({ revoke: { step, last } }),
      ClosedRevoke: ($) => $.evolve({ revoke: null }),
      Revoked: ($) =>
        $.evolve({
          revoke: null,
          open: (open) => ($.model.revoke?.last === true ? null : open),
        }),
      OpenedCreateMenu: ($) => $.evolve({ createMenuOpen: true }),
      ClosedCreateMenu: ($) => $.evolve({ createMenuOpen: false }),
      PickedCreateLink: ($, { environmentId }) =>
        $.evolve({ createMenuOpen: false }).emit(
          AccessClientsEvents.PressedCreateLink({ environmentId }),
        ),
      PressedUseInAnotherApp: ($) => $.emit(AccessClientsEvents.PressedUseInAnotherApp()),
      PressedRevokeLink: ($, { environmentId, id, label }) =>
        $.model.revokingLink !== null
          ? $.model
          : $.evolve({ revokingLink: id }).run(
              RevokePairingLink.make({ environmentId, id }).pipe(
                Command.match({
                  onSuccess: () => AccessClientsMessage.CompletedRevokeLink({ error: null }),
                  onFailure: (error) =>
                    AccessClientsMessage.CompletedRevokeLink({
                      error:
                        accessFailureMessage(
                          error._tag === "SettingsAgentsRequestError" ? error.cause : error,
                          label,
                          messagesFor($.reads.i18n.locale),
                        ) ?? SettingsAgentsApi.settingsAgentsErrorText(error),
                    }),
                }),
              ),
            ),
      CompletedRevokeLink: ($, { error }) => {
        const step = $.evolve({ revokingLink: null });
        if (error === null) return step;
        const m = messagesFor($.reads.i18n.locale);
        return step.send(
          Toast.Owner,
          Toast.add({
            id: "access-clients:revoke-link",
            variant: "error",
            title: m(msg("Could not revoke pairing link")),
            description: error,
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const single = h.props.environmentId;
      const members = Option.getOrElse(AsyncResult.value(h.queries.access), () => []).filter(
        (member) => single === null || member.environmentId === single,
      );
      const retrying = h.queries.access.waiting;
      const environments = members.map((member) => environmentOf(member, retrying));
      const deviceKey = Option.getOrNull(AsyncResult.value(h.queries.deviceKey));
      const nowMs = appClockMs(h.reads.now);
      const rows = buildAccessClientRows(environments, deviceKey, nowMs, m);
      const columns = accessColumns(environments);
      const unread = environments.filter(({ failure }) => failure !== null);
      const emptyNote = rows.length > 0 ? null : emptyAccessNote(environments);
      const empty = emptyNote === null ? null : m(emptyNote);
      const notes = [
        ...[
          offlineAccessNote(environments),
          hiddenAccessNote(environments),
          pairingLinksDeniedNote(environments),
        ]
          .flatMap((note) => (note === null ? [] : [m(note)]))
          .filter((note) => note !== empty),
        single !== null
          ? null
          : m(
              msg(
                "Pick one environment above to change its own settings, such as network access and T3 Connect.",
              ),
            ),
      ].filter((note) => note !== null);
      const loading = AsyncResult.isInitial(h.queries.access);
      const revocable = otherClientsTargets(environments, deviceKey);
      const linkable = environments.filter(({ online, canCreateLink }) => online && canCreateLink);
      return h.div.class("contents").children(
        Settings.Section(h, {
          id: ALL_CLIENTS_SECTION_ID,
          title: m(msg("Clients")),
          headerAction: h.div.class("flex flex-wrap items-center justify-end gap-2").children(
            single === null
              ? null
              : Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: AccessClientsMessage.PressedUseInAnotherApp(),
                }).children(
                  LucideIcon(h, Plug, { size: 12 }).attr("class", "size-3 shrink-0"),
                  m(msg("Use in another app (MCP)")),
                ),
            revocable.length === 0
              ? null
              : Button(h, {
                  size: "xs",
                  variant: "destructive-outline",
                  onPress: revokeOthers(revocable, m),
                }).children(m(msg("Sign out all other clients"))),
            single === null
              ? linkable.length === 0
                ? null
                : CreateLinkMenu(h, linkable, model.createMenuOpen, m)
              : environments.some(({ canWrite }) => canWrite)
                ? Button(h, {
                    size: "xs",
                    onPress: AccessClientsMessage.PickedCreateLink({ environmentId: single }),
                  }).children(
                    LucideIcon(h, Plus, { size: 12 }).attr("class", "size-3 shrink-0"),
                    m(msg("Create link")),
                  )
                : null,
          ),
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
          : ClientDetails(h, model, model.open, environments, rows, deviceKey, nowMs, m, {
              // apps/web counts a broadcast as on until the settings load: nothing revokes on air.
              broadcasting: Option.match(AsyncResult.value(h.queries.client), {
                onNone: () => true,
                onSome: (settings) => settings.broadcastMode,
              }),
            }),
        model.revoke === null
          ? null
          : AccessRevokeDialog(h, {
              props: { step: model.revoke.step },
              onEmit: (event) =>
                event._tag === "Revoked"
                  ? AccessClientsMessage.Revoked()
                  : AccessClientsMessage.ClosedRevoke(),
            }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAccessAcrossEnvironments.layer,
      GetDeviceKey.layer,
      RetryAccess.layer,
      RevokePairingLink.layer,
      LiveClientSettings.layer,
    ]),
  );

/** apps/web's offerApproval: only one environment's own setting can be turned on first. */
const approvalOffer = (
  environments: ReadonlyArray<AccessEnvironment>,
  signsBackIn: boolean,
): EnvironmentId | null => {
  const [environment] = environments;
  return signsBackIn &&
    environments.length === 1 &&
    environment?.approvalRequired === false &&
    environment.canWrite
    ? environment.environmentId
    : null;
};

const revokeOthers = (revocable: ReadonlyArray<AccessEnvironment>, m: Messages) =>
  AccessClientsMessage.PressedRevoke({
    step: {
      ...otherClientsRevocationCopy(revocable, m),
      confirm: m(msg("Sign out all other clients")),
      failed: false,
      requireApproval: approvalOffer(
        revocable,
        revocable.some(({ lists }) => revokesConnectDevices(lists)),
      ),
      run: {
        _tag: "Others",
        targets: revocable.map(({ environmentId, label }) => ({ environmentId, label })),
      },
    },
    last: false,
  });

const CreateLinkMenu = (
  h: H,
  linkable: ReadonlyArray<AccessEnvironment>,
  open: boolean,
  m: Messages,
) =>
  Menu.Root(h, {
    key: "access-create-link",
    props: {
      open,
      items: linkable.map(({ environmentId, label }) => ({ value: environmentId, label })),
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => AccessClientsMessage.OpenedCreateMenu(),
      onClose: () => AccessClientsMessage.ClosedCreateMenu(),
      onPick: (value) =>
        AccessClientsMessage.PickedCreateLink({ environmentId: EnvironmentId.make(value) }),
    }),
    view: (parts) =>
      h.div.class("contents").children(
        Button(h, { size: "xs", element: parts.trigger({ element: h.button }) }).children(
          LucideIcon(h, Plus, { size: 12 }).attr("class", "size-3 shrink-0"),
          m(msg("Create link")),
        ),
        Menu.Popup(h, parts).children(
          linkable.map(({ environmentId, label, machine }) =>
            Menu.Item(h, parts, { value: environmentId })
              .key(environmentId)
              .children(
                h.span.attr("aria-hidden", "true").children(MachineIcon(h, machine, 14)),
                h.span.attr("dir", textDirection(label)).children(label),
              ),
          ),
        ),
      ),
  });

const ClientsTable = (
  h: H,
  rows: ReadonlyArray<AccessClientRow>,
  environments: ReadonlyArray<AccessEnvironment>,
  m: Messages,
) => {
  const groups = [
    {
      title: m(msg("Devices")),
      rows: rows.filter(({ kind }) => kind !== "sessions" && kind !== "link"),
    },
    { title: m(msg("Other clients")), rows: rows.filter(({ kind }) => kind === "sessions") },
    { title: m(msg("Pairing links")), rows: rows.filter(({ kind }) => kind === "link") },
  ].filter((group) => group.rows.length > 0);
  return h.div
    .class(
      "overflow-hidden rounded-[inherit] [--table-min-width:calc(10rem+var(--environments)*8rem)] sm:[--table-min-width:calc(18rem+var(--environments)*8rem)]",
    )
    .attr("style", `--environments: ${environments.length}`)
    .children(
      Table.Root(h)
        .class("table-fixed min-w-(--table-min-width)")
        .attr("aria-label", m(msg("Clients")))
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
                  const press = AccessClientsMessage.PressedRow({
                    key: row.key,
                    request,
                    link: row.kind === "link" ? (row.link?.id ?? null) : null,
                  });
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
      .children(
        LucideIcon(h, row.kind === "link" ? Link : CLIENT_ICONS[row.deviceType], { size: 16 }),
      ),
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
  options: { readonly broadcasting: boolean },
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
                    open.key.startsWith("link:")
                      ? m(msg("This pairing link has been used, revoked, or has expired."))
                      : m(msg("This client isn't listed by any connected environment.")),
                  ),
                ),
              ]
            : row.kind === "link"
              ? LinkPage(h, dialog, model, row, nowMs, m, options)
              : ClientPage(h, dialog, row, environments, deviceKey, nowMs, m, options),
      }),
  });
};

/** A link this page didn't create: its code was never given here, so it can only be revoked. */
const LinkPage = (
  h: H,
  dialog: Parameters<Parameters<typeof Dialog.Root>[1]["view"]>[0],
  model: typeof AccessClientsModel.Type,
  row: AccessClientRow,
  nowMs: number,
  m: Messages,
  { broadcasting }: { readonly broadcasting: boolean },
) => {
  const environment = row.places[0]?.environment;
  const link = row.link;
  if (environment === undefined || link === null) return [];
  const revoking = model.revokingLink === link.id;
  return [
    Dialog.Header(h).children(
      Dialog.Title(h, dialog).children(m(msg("Pairing link"))),
      Dialog.Description(h, dialog)
        .attr("dir", textDirection(environment.label))
        .children(environment.label),
    ),
    Dialog.Panel(h).children(
      h.div
        .attr("data-broadcast-private", "")
        .class(
          "flex items-center gap-3 rounded-xl border border-border/60 bg-card/40 px-3 py-3 text-foreground shadow-xs/5 sm:px-4",
        )
        .children(
          h.div
            .class("min-w-0 flex-1 space-y-1")
            .children(
              h.p
                .class("text-sm font-medium")
                .attr("dir", textDirection(row.name))
                .children(row.name),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    openLinkLeft(
                      Date.parse(link.expiresAt) - toServerClock(environment.environmentId, nowMs),
                    ),
                  ),
                ),
              h.p
                .class("text-2xs text-muted-foreground/70")
                .children(m(msg("Create a new link to share from this client."))),
            ),
          environment.canWrite && !broadcasting
            ? Button(h, {
                size: "xs",
                variant: "destructive-outline",
                disabled: revoking,
                onPress: AccessClientsMessage.PressedRevokeLink({
                  environmentId: environment.environmentId,
                  id: link.id,
                  label: environment.label,
                }),
              })
                .attr("aria-label", m(msg`Revoke ${{ name: row.name }}`))
                .children(revoking ? m(msg("Revoking…")) : m(msg("Revoke")))
            : null,
        ),
    ),
  ];
};

const ClientPage = (
  h: H,
  dialog: Parameters<Parameters<typeof Dialog.Root>[1]["view"]>[0],
  row: AccessClientRow,
  environments: ReadonlyArray<AccessEnvironment>,
  deviceKey: string | null,
  nowMs: number,
  m: Messages,
  { broadcasting }: { readonly broadcasting: boolean },
) => {
  const signsBackIn = row.places.some(
    ({ approved, sessions }) => approved !== null || sessions.some(isConnectClientSession),
  );
  const revocation = deviceRevocation(row, environments, deviceKey);
  const note = clientPageNote(row, revocation, m);
  const deviceStep = (device: DeviceRevocation, targets: ReadonlyArray<AccessEnvironment>) => {
    // What the confirmation names is what gets written, whatever arrives while it is open.
    const confirmed = { ...device, targets };
    return AccessClientsMessage.PressedRevoke({
      step: {
        ...deviceRevocationCopy(confirmed, row, m),
        failed: false,
        requireApproval: approvalOffer(targets, signsBackIn),
        run: {
          _tag: "Device",
          proofKey: device.proofKey,
          name: device.name,
          targets: targets.map(({ environmentId, label }) => ({ environmentId, label })),
        },
      },
      last: targets.length === row.places.length,
    });
  };
  const sessionStep = (place: AccessPlace) =>
    AccessClientsMessage.PressedRevoke({
      step: {
        ...sessionRevocationCopy(place, deviceKey, formatAccessTimestamp, m),
        confirm: m(msg("Revoke")),
        failed: false,
        requireApproval: approvalOffer(
          [place.environment],
          isConnectClientSession(place.sessions[0]!),
        ),
        run: {
          _tag: "Session",
          environmentId: place.environment.environmentId,
          label: place.environment.label,
          sessionId: place.sessions[0]!.sessionId,
        },
      },
      last: row.places.length === 1,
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
            const revoke = broadcasting
              ? null
              : row.kind === "sessions" || (row.kind === "device" && revocation === null)
                ? environment.canWrite && environment.read === "ready" && sessions.length > 0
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
    revocation !== null && revocation.targets.length > 1 && !broadcasting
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
