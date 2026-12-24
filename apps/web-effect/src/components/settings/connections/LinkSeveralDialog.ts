import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  linkBatchBlockLabel,
  linkBatchCandidates,
  type LinkBatchBlock,
} from "@t3tools/client-runtime/link-batch";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { msg, n, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import {
  CheckLinkMint,
  LinkMachine,
  LinkToMachine,
  LoadLinkMachines,
} from "../../cloud/cloudConnectionCommands.ts";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { Button, Checkbox, Dialog, NativeSelect } from "../../../ui/index.ts";
import { AGENTS_ACCESS_LEVELS } from "../AgentsScopes.ts";
import { MachineIcon } from "../AgentsMachineIcon.ts";

// apps/web's LinkSeveralEnvironmentsDialog: links the machines this app already reaches in one
// go, each with a pairing code minted on that machine and handed straight to the link. No code is
// held in state. The "also link back" offer is not ported.

/** Pairings a batch opens at once, as client-runtime's runLinkBatch. */
const LINK_BATCH_CONCURRENCY = 4;

const Outcome = Schema.Union([
  Schema.TaggedStruct("Linked", {}),
  Schema.TaggedStruct("Failed", { detail: Schema.NullOr(Schema.String) }),
]);

export const LinkSeveralDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

export const LinkSeveralMessage = UiSchema.TaggedEnum({
  ReceivedMachines: { machines: Schema.Array(LinkMachine) },
  ReceivedMintable: { environmentId: EnvironmentId, mintable: Schema.Boolean },
  ToggledMachine: { environmentId: EnvironmentId, checked: Schema.Boolean },
  PressedSelectAll: {},
  ChangedAccess: { value: Schema.String },
  PressedLink: {},
  CompletedLink: { environmentId: EnvironmentId, outcome: Outcome },
  ToggledLinkBack: { checked: Schema.Boolean },
  CompletedLinkBack: { environmentId: EnvironmentId, outcome: Outcome },
  RequestedClose: {},
});
type Msg = typeof LinkSeveralMessage.Type;

const isAccess = Schema.is(AuthMcpClientAccess);

/** One machine is done: it leaves `linking`, and the next queued one starts. */
const finishMachine = (
  model: {
    readonly linking: ReadonlyArray<EnvironmentId>;
    readonly queue: ReadonlyArray<EnvironmentId>;
    readonly machines: ReadonlyArray<LinkMachine> | null;
  },
  environmentId: EnvironmentId,
  outcomes: Readonly<Record<string, typeof Outcome.Type>>,
) => {
  const linking = model.linking.filter((id) => id !== environmentId);
  const [nextId, ...queue] = model.queue;
  return {
    patch: {
      outcomes,
      linking,
      queue,
      // What failed stays picked, so linking again retries only those.
      ...(linking.length === 0
        ? {
            selected: Object.entries(outcomes).flatMap(([id, result]) =>
              result._tag === "Failed" ? [EnvironmentId.make(id)] : [],
            ),
          }
        : {}),
    },
    nextMachine: (model.machines ?? []).find((machine) => machine.environmentId === nextId),
  };
};

const linkCommand = (
  machine: LinkMachine,
  access: AuthMcpClientAccess,
  locale: string,
  source: EnvironmentId | null | undefined,
) =>
  LinkToMachine.make({
    ...(source === null || source === undefined ? {} : { source }),
    urls: machine.urls,
    pairingCode: "",
    access,
    expected: { environmentId: machine.environmentId, label: machine.label },
    mint: true,
  }).pipe(
    Command.map((outcome) =>
      LinkSeveralMessage.CompletedLink({
        environmentId: machine.environmentId,
        outcome:
          outcome.error === null
            ? { _tag: "Linked" }
            : {
                _tag: "Failed",
                // A failed mint reports no detail, as runLinkBatch's "no_code".
                detail: outcome.mintFailed
                  ? null
                  : resolveMarkedText(outcome.error, messagesFor(locale)),
              },
      }),
    ),
  );

export const LinkSeveralDialog = Html.component({
  name: "LinkSeveralDialog",
  props: Schema.Struct({
    sourceLabel: Schema.NullOr(Schema.String),
    /** The environment the links are made on; this page's own when null. */
    sourceEnvironmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
    /** Machines picked before the dialog opened, as apps/web's `preset`. */
    preset: Schema.optionalKey(Schema.Array(EnvironmentId)),
    /** Lists only the `preset` machines: they were picked for this link. */
    presetOnly: Schema.optionalKey(Schema.Boolean),
    /** The machines the source already links to; null while its links are unknown. */
    linked: Schema.NullOr(Schema.Array(EnvironmentId)),
    /**
     * apps/web's link-back offer: the source as a link target, and the machines that can link
     * back to it with no pasted code (client-runtime's linkBackOffer). Null hides the option.
     */
    linkBack: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          source: Schema.Struct({
            environmentId: EnvironmentId,
            label: Schema.String,
            urls: Schema.Array(Schema.String),
          }),
          offered: Schema.Array(EnvironmentId),
        }),
      ),
    ),
  }),
  events: LinkSeveralDialogEvents,
  model: Schema.Struct({
    machines: Schema.NullOr(Schema.Array(LinkMachine)),
    mintable: Schema.Record(Schema.String, Schema.Boolean),
    selected: Schema.Array(EnvironmentId),
    access: AuthMcpClientAccess,
    linking: Schema.Array(EnvironmentId),
    /** Picked machines not started yet. */
    queue: Schema.Array(EnvironmentId),
    outcomes: Schema.Record(Schema.String, Outcome),
    alsoLinkBack: Schema.Boolean,
    /** How each machine's link back went, when it was asked for. */
    back: Schema.Record(Schema.String, Outcome),
  }),
  message: LinkSeveralMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        machines: null,
        mintable: {},
        selected: [...($.props.preset ?? [])],
        access: "approval-required",
        linking: [],
        queue: [],
        outcomes: {},
        alsoLinkBack: false,
        back: {},
      }).run(
        LoadLinkMachines.make().pipe(
          Command.map((machines) => LinkSeveralMessage.ReceivedMachines({ machines })),
        ),
      ),
    update: {
      ReceivedMachines: ($, { machines }) =>
        $.evolve({ machines }).run(
          ...machines
            .filter((machine) => !machine.connectOnly)
            .map((machine) =>
              CheckLinkMint.make({ environmentId: machine.environmentId }).pipe(
                Command.map(({ environmentId, mintable }) =>
                  LinkSeveralMessage.ReceivedMintable({ environmentId, mintable }),
                ),
              ),
            ),
        ),
      ReceivedMintable: ($, { environmentId, mintable }) =>
        $.evolve({ mintable: (current) => ({ ...current, [environmentId]: mintable }) }),
      ToggledMachine: ($, { environmentId, checked }) =>
        $.evolve({
          selected: (selected) =>
            checked
              ? [...selected.filter((id) => id !== environmentId), environmentId]
              : selected.filter((id) => id !== environmentId),
        }),
      PressedSelectAll: ($) => {
        const selectable = selectableOf($.props, $.model).map((machine) => machine.environmentId);
        const chosen = $.model.selected.filter((id) => selectable.includes(id));
        return $.evolve({ selected: chosen.length === selectable.length ? [] : selectable });
      },
      ChangedAccess: ($, { value }) => (isAccess(value) ? $.evolve({ access: value }) : $.model),
      PressedLink: ($) => {
        if ($.model.linking.length > 0) return $.model;
        const chosen = selectableOf($.props, $.model).filter((machine) =>
          $.model.selected.includes(machine.environmentId),
        );
        if (chosen.length === 0) return $.model;
        // The first few start now; each finished one starts the next, as runLinkBatch's workers.
        return $.evolve({
          linking: chosen.map((machine) => machine.environmentId),
          queue: chosen.slice(LINK_BATCH_CONCURRENCY).map((machine) => machine.environmentId),
        }).run(
          ...chosen
            .slice(0, LINK_BATCH_CONCURRENCY)
            .map((machine) =>
              linkCommand(
                machine,
                $.model.access,
                $.reads.i18n.locale,
                $.props.sourceEnvironmentId,
              ),
            ),
        );
      },
      ToggledLinkBack: ($, { checked }) => $.evolve({ alsoLinkBack: checked }),
      CompletedLinkBack: ($, { environmentId, outcome }) => {
        const step = finishMachine($.model, environmentId, $.model.outcomes);
        const next = $.evolve({
          ...step.patch,
          back: { ...$.model.back, [environmentId]: outcome },
        });
        return step.nextMachine === undefined
          ? next
          : next.run(
              linkCommand(
                step.nextMachine,
                $.model.access,
                $.reads.i18n.locale,
                $.props.sourceEnvironmentId,
              ),
            );
      },
      CompletedLink: ($, { environmentId, outcome }) => {
        const linkBack = $.props.linkBack ?? null;
        // The link back is made on the machine just linked, to the source, once its own link is.
        if (
          outcome._tag === "Linked" &&
          $.model.alsoLinkBack &&
          linkBack !== null &&
          linkBack.offered.includes(environmentId)
        ) {
          return $.evolve({ outcomes: { ...$.model.outcomes, [environmentId]: outcome } }).run(
            LinkToMachine.make({
              source: environmentId,
              urls: linkBack.source.urls,
              pairingCode: "",
              access: $.model.access,
              expected: {
                environmentId: linkBack.source.environmentId,
                label: linkBack.source.label,
              },
              mint: true,
            }).pipe(
              Command.map((result) =>
                LinkSeveralMessage.CompletedLinkBack({
                  environmentId,
                  outcome:
                    result.error === null
                      ? { _tag: "Linked" }
                      : {
                          _tag: "Failed",
                          detail: result.mintFailed
                            ? null
                            : resolveMarkedText(result.error, messagesFor($.reads.i18n.locale)),
                        },
                }),
              ),
            ),
          );
        }
        const step = finishMachine($.model, environmentId, {
          ...$.model.outcomes,
          [environmentId]: outcome,
        });
        const next = $.evolve(step.patch);
        return step.nextMachine === undefined
          ? next
          : next.run(
              linkCommand(
                step.nextMachine,
                $.model.access,
                $.reads.i18n.locale,
                $.props.sourceEnvironmentId,
              ),
            );
      },
      RequestedClose: ($) =>
        $.model.linking.length > 0 ? $.model : $.emit(LinkSeveralDialogEvents.Closed()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const candidates = candidatesOf(h.props, model);
      const selectable = selectableOf(h.props, model);
      const chosen = selectable.filter((machine) => model.selected.includes(machine.environmentId));
      const busy = model.linking.length > 0;
      const results = Object.values(model.outcomes);
      const failed = results.filter((result) => result._tag === "Failed").length;
      const linked = results.length - failed;
      const backFailed = Object.values(model.back).filter(
        (result) => result._tag === "Failed",
      ).length;
      const linkBack = h.props.linkBack ?? null;
      const backOffered =
        linkBack !== null &&
        selectable.some((machine) => linkBack.offered.includes(machine.environmentId));
      const oneWayOnly =
        linkBack === null
          ? 0
          : chosen.filter((machine) => !linkBack.offered.includes(machine.environmentId)).length;
      const access = AGENTS_ACCESS_LEVELS.find((level) => level.access === model.access);
      return Dialog.Root(h, {
        key: "link-several",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => LinkSeveralMessage.RequestedClose() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(
                  h.props.sourceLabel === null
                    ? m(msg("Link several environments"))
                    : m(msg`Link several machines from ${{ source: h.props.sourceLabel }}`),
                ),
                Dialog.Description(h, dialog).children(
                  m(
                    msg(
                      "Agents here can then launch, message and wait on threads on each machine you pick. Each appears under Authorized clients in that machine's Sharing & access, where it can be revoked.",
                    ),
                  ),
                ),
              ),
              Dialog.Panel(h).children(
                h.form
                  .attr("id", "link-several-form")
                  .class("space-y-4")
                  .on("submit", () => LinkSeveralMessage.PressedLink())
                  .children(
                    model.machines !== null && candidates.length === 0
                      ? h.p
                          .class("text-sm text-muted-foreground")
                          .children(
                            h.props.presetOnly === true
                              ? m(
                                  msg(
                                    "This app is not connected to any of the machines you picked.",
                                  ),
                                )
                              : m(
                                  msg(
                                    "This app knows no other machines. Add them under Environments first.",
                                  ),
                                ),
                          )
                      : h.div.class("space-y-1.5").children(
                          h.div.class("flex items-center justify-between gap-2").children(
                            h.span
                              .class("text-xs font-medium text-foreground")
                              .children(m(msg("Machines"))),
                            Button(h, {
                              size: "xs",
                              variant: "ghost-muted",
                              disabled: busy || selectable.length === 0,
                              onPress: LinkSeveralMessage.PressedSelectAll(),
                            }).children(
                              chosen.length === selectable.length && selectable.length > 0
                                ? m(msg("Select none"))
                                : m(msg("Select all")),
                            ),
                          ),
                          h.props.linked === null
                            ? h.div
                                .attr("role", "status")
                                .class("text-xs text-muted-foreground")
                                .children(m(msg("Checking which machines are already linked…")))
                            : null,
                          h.ul
                            .class("max-h-72 divide-y overflow-y-auto rounded-lg border")
                            .children(
                              candidates.map(({ machine, blocked }) =>
                                MachineRow(h, machine, blocked, model, busy, m),
                              ),
                            ),
                        ),
                    results.length > 0 && !busy
                      ? h.p
                          .attr("role", "status")
                          .class("text-xs text-muted-foreground")
                          .children(
                            failed === 0
                              ? m(
                                  msg`${plural({ linked }, { one: part`Linked ${n} machine.`, other: part`Linked ${n} machines.` })}`,
                                )
                              : m(
                                  msg`Linked ${{ linked }} of ${{ total: results.length }}. The ones that failed stay selected, so you can try them again.`,
                                ),
                            backFailed > 0
                              ? ` ${m(
                                  msg`${plural({ count: backFailed }, { one: part`${n} machine could not link back.`, other: part`${n} machines could not link back.` })}`,
                                )}`
                              : null,
                          )
                      : null,
                    h.div.class("space-y-1.5").children(
                      h.span
                        .class("block text-xs font-medium")
                        .children(m(msg("What agents here may do there"))),
                      NativeSelect(h, {
                        label: m(msg("What agents here may do there")),
                        value: model.access,
                        disabled: busy,
                        options: AGENTS_ACCESS_LEVELS.map((level) => ({
                          value: level.access,
                          label: m(level.label),
                        })),
                        onChange: (value) => LinkSeveralMessage.ChangedAccess({ value }),
                      }),
                      h.p
                        .class("text-xs text-muted-foreground")
                        .children(
                          `${access === undefined ? "" : m(access.description)} ${m(
                            msg(
                              "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.",
                            ),
                          )}`,
                        ),
                    ),
                    backOffered && linkBack !== null
                      ? h.label
                          .class(
                            "flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default",
                          )
                          .children(
                            Checkbox(h, {
                              key: "also-link-back",
                              checked: model.alsoLinkBack,
                              disabled: busy,
                              label: m(
                                msg`Also link each machine back to ${{ source: linkBack.source.label }}`,
                              ),
                              onCheckedChange: (checked) =>
                                LinkSeveralMessage.ToggledLinkBack({ checked }),
                            }),
                            h.span
                              .class("min-w-0 space-y-0.5")
                              .children(
                                h.span
                                  .class("block font-medium text-foreground")
                                  .children(
                                    m(
                                      msg`Also link each machine back to ${{ source: linkBack.source.label }}`,
                                    ),
                                  ),
                                h.span
                                  .class("block text-xs text-muted-foreground")
                                  .children(
                                    m(
                                      msg`Agents there can then work on ${{ source: linkBack.source.label }} too.`,
                                    ),
                                    model.alsoLinkBack && oneWayOnly > 0
                                      ? ` ${m(
                                          msg`${plural({ count: oneWayOnly }, { one: part`${n} machine stays one-way.`, other: part`${n} machines stay one-way.` })}`,
                                        )}`
                                      : null,
                                  ),
                              ),
                          )
                      : null,
                  ),
              ),
              Dialog.Footer(h, { variant: "bare" }).children(
                Button(h, {
                  variant: "outline",
                  disabled: busy,
                  onPress: LinkSeveralMessage.RequestedClose(),
                }).children(results.length > 0 ? m(msg("Done")) : m(msg("Cancel"))),
                results.length > 0 && !busy && chosen.length === 0
                  ? null
                  : Button(h, {
                      type: "submit",
                      disabled: busy || chosen.length === 0,
                    })
                      .attr("form", "link-several-form")
                      .children(
                        busy
                          ? m(msg("Linking…"))
                          : m(
                              msg`${plural({ count: chosen.length }, { one: part`Link ${n} machine`, other: part`Link ${n} machines` })}`,
                            ),
                      ),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([LoadLinkMachines.layer, CheckLinkMint.layer, LinkToMachine.layer]));

type Props = {
  readonly linked: ReadonlyArray<EnvironmentId> | null;
  readonly sourceEnvironmentId?: EnvironmentId | null;
  readonly preset?: ReadonlyArray<EnvironmentId>;
  readonly presetOnly?: boolean;
};
type Model = {
  readonly machines: ReadonlyArray<LinkMachine> | null;
  readonly mintable: Readonly<Record<string, boolean>>;
  readonly outcomes: Readonly<Record<string, typeof Outcome.Type>>;
};

/** client-runtime's linkBatchCandidates over the machines this app saved. */
const candidatesOf = (props: Props, model: Model) =>
  linkBatchCandidates(
    (model.machines ?? [])
      .filter(
        (machine) =>
          !machine.connectOnly &&
          machine.environmentId !== props.sourceEnvironmentId &&
          (props.presetOnly !== true || (props.preset ?? []).includes(machine.environmentId)),
      )
      .map((machine) => ({
        ...machine,
        linked: props.linked?.includes(machine.environmentId) === true,
        saved: null,
      })),
    new Set(
      Object.entries(model.mintable).flatMap(([id, mintable]) =>
        mintable ? [EnvironmentId.make(id)] : [],
      ),
    ),
    props.linked === null ? "loading" : "loaded",
  );

const selectableOf = (props: Props, model: Model) =>
  candidatesOf(props, model).flatMap(({ machine, blocked }) =>
    blocked === null && model.outcomes[machine.environmentId]?._tag !== "Linked" ? [machine] : [],
  );

const MachineRow = (
  h: Html.H<Msg>,
  machine: LinkMachine,
  blocked: LinkBatchBlock | null,
  model: {
    readonly selected: ReadonlyArray<EnvironmentId>;
    readonly linking: ReadonlyArray<EnvironmentId>;
    readonly outcomes: Readonly<Record<string, typeof Outcome.Type>>;
    readonly back: Readonly<Record<string, typeof Outcome.Type>>;
  },
  busy: boolean,
  m: M,
) => {
  const id = machine.environmentId;
  const outcome = model.outcomes[id];
  const back = outcome?._tag === "Linked" ? model.back[id] : undefined;
  const available = blocked === null && outcome?._tag !== "Linked";
  const status = model.linking.includes(id)
    ? m(msg("Linking…"))
    : outcome?._tag === "Linked"
      ? back?._tag === "Linked"
        ? m(
            msg({
              context: "status of a machine that was just linked in both directions",
            })`Linked both ways`,
          )
        : back?._tag === "Failed"
          ? m(
              msg({
                context:
                  "status of a machine: the link to it was made, the link back from it failed",
              })`Linked one way`,
            )
          : m(msg({ context: "status of a machine that was just linked" })`Linked`)
      : outcome?._tag === "Failed"
        ? m(msg("Could not link"))
        : blocked === null
          ? null
          : linkBatchBlockLabel(blocked, m);
  return h.li.key(id).children(
    h.label
      .class(
        "flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm has-data-disabled:cursor-default",
      )
      .children(
        Checkbox(h, {
          key: `link-several:${id}`,
          checked: available && model.selected.includes(id),
          disabled: busy || !available,
          label: machine.label,
          onCheckedChange: (checked) =>
            LinkSeveralMessage.ToggledMachine({ environmentId: id, checked }),
        }),
        MachineIcon(h, machine.machine).attr("class", "size-4 shrink-0 text-muted-foreground"),
        h.span
          .class("min-w-0 flex-1")
          .children(
            h.span
              .class("block truncate font-medium")
              .attr("dir", textDirection(machine.label))
              .children(machine.label),
            outcome?._tag === "Failed" && outcome.detail !== null
              ? h.span.class("block text-xs text-destructive").children(outcome.detail)
              : null,
            back?._tag === "Failed"
              ? h.span
                  .class("block text-xs text-destructive")
                  .children(
                    m(
                      msg`Could not link back: ${{ reason: back.detail ?? m(msg("Could not link")) }}`,
                    ),
                  )
              : null,
          ),
        status === null
          ? null
          : h.span
              .class(
                outcome?._tag === "Failed" || back?._tag === "Failed"
                  ? "shrink-0 text-xs text-destructive"
                  : "shrink-0 text-xs text-muted-foreground",
              )
              .children(status),
      ),
  );
};
