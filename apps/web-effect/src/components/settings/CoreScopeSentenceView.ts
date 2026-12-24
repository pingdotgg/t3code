import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Schema from "effect/Schema";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProjectItem } from "../../model.ts";
import { CoreScopeSentence } from "./CoreScopeSentence.ts";

const MenuId = Schema.Literals(["project", "environment", "checkout"]);

const ScopeEnvironmentItem = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  address: Schema.String,
  displayUrl: Schema.optional(Schema.NullOr(Schema.String)),
  pinned: Schema.Boolean,
  offline: Schema.optional(Schema.Boolean),
});

export const CoreScopeSentenceEvents = UiSchema.TaggedEnum({
  OpenedMenu: { menu: MenuId },
  ClosedMenu: {},
  PickedProject: { project: Schema.NullOr(Schema.String) },
  PickedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  PickedCheckout: { checkout: Schema.NullOr(Schema.String) },
  PressedPinEnvironment: { environmentId: EnvironmentId, pinned: Schema.Boolean },
});
const Events = CoreScopeSentenceEvents;

const Message = UiSchema.TaggedEnum({
  RequestedOpen: { menu: MenuId },
  RequestedClose: {},
  UpdatedQuery: { query: Schema.String },
  HighlightedRow: { value: Schema.NullOr(Schema.String), keyboard: Schema.Boolean },
  PickedProject: { project: Schema.NullOr(Schema.String) },
  PickedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  PickedCheckout: { checkout: Schema.NullOr(Schema.String) },
  PressedPinEnvironment: { environmentId: EnvironmentId, pinned: Schema.Boolean },
});

const closed = { query: "", highlighted: null, scroll: null };

/**
 * The scope sentence with its open menu's search, highlight and scroll as its own state, as
 * apps/web keeps them in each menu: typing in a scope search redraws the sentence, not the page.
 */
export const CoreScopeSentenceView = Html.component({
  name: "CoreScopeSentence",
  props: Schema.Struct({
    projects: Schema.Array(ProjectItem),
    project: Schema.NullOr(Schema.String),
    checkout: Schema.NullOr(Schema.String),
    favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    environments: Schema.Array(ScopeEnvironmentItem),
    primaryEnvironmentId: Schema.NullOr(EnvironmentId),
    environment: Schema.NullOr(EnvironmentId),
    singleEnvironment: Schema.Boolean,
    /** The page keeps which menu is open: its project icons and environment order follow it. */
    openMenu: Schema.NullOr(MenuId),
    pinShortcut: Schema.NullOr(Schema.String),
    keybindings: ResolvedKeybindingsConfig,
  }),
  model: Schema.Struct({
    query: Schema.String,
    highlighted: Schema.NullOr(Schema.String),
    scroll: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: Events,
  reads: { i18n: I18n },
}).make({
  init: () => closed,
  update: {
    RequestedOpen: ($, { menu }) => $.set(closed).emit(Events.OpenedMenu({ menu })),
    RequestedClose: ($) => $.set(closed).emit(Events.ClosedMenu()),
    UpdatedQuery: ($, { query }) => $.evolve({ query, scroll: null }),
    HighlightedRow: ($, { value, keyboard }) =>
      $.evolve(keyboard ? { highlighted: value, scroll: value } : { highlighted: value }),
    PickedProject: ($, { project }) => $.set(closed).emit(Events.PickedProject({ project })),
    PickedEnvironment: ($, { environmentId }) =>
      $.set(closed).emit(Events.PickedEnvironment({ environmentId })),
    PickedCheckout: ($, { checkout }) => $.set(closed).emit(Events.PickedCheckout({ checkout })),
    PressedPinEnvironment: ($, { environmentId, pinned }) =>
      $.emit(Events.PressedPinEnvironment({ environmentId, pinned })),
  },
  view: (h, model) =>
    CoreScopeSentence(h, messagesFor(h.reads.i18n.locale), {
      ...h.props,
      query: model.query,
      highlighted: model.highlighted,
      scrollKey: model.scroll,
      onOpen: (menu) => Message.RequestedOpen({ menu }),
      onClose: () => Message.RequestedClose(),
      onQuery: (query) => Message.UpdatedQuery({ query }),
      onHighlight: (value, keyboard) => Message.HighlightedRow({ value, keyboard }),
      onPickProject: (project) => Message.PickedProject({ project }),
      onPickEnvironment: (environmentId) => Message.PickedEnvironment({ environmentId }),
      onPickCheckout: (checkout) => Message.PickedCheckout({ checkout }),
      onPinEnvironment: (environmentId, pinned) =>
        Message.PressedPinEnvironment({ environmentId, pinned }),
    }),
});
