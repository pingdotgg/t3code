import {
  action,
  createLibrary,
  defineComponent,
  type DefinedComponent,
  type Library,
} from "@openuidev/lang-core";
import { z } from "zod/v4";

/**
 * The one component library agents may use in a Hub answer, kept small because every component
 * costs prompt tokens each turn and is drawn by hand in the web client. Nothing here takes HTML,
 * a self-loading URL or a tool call. Prop order is the positional argument order, so reordering
 * a prop breaks stored answers.
 */

const tone = z.enum(["info", "success", "warning", "danger"]);

// Placeholder renderer for the server, which only needs the schemas to write the prompt.
const NO_RENDERER = null;

const def = <T extends z.ZodObject>(name: string, props: T, description: string) =>
  defineComponent({ name, props, description, component: NO_RENDERER });

const Text = def(
  "Text",
  z.object({ text: z.string(), tone: z.enum(["muted", "strong"]).optional() }),
  "",
);
const List = def(
  "List",
  z.object({ items: z.array(z.string()), ordered: z.boolean().optional() }),
  "",
);
const Table = def(
  "Table",
  z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
  }),
  "rows hold cells in column order",
);
const Fact = def(
  "Fact",
  z.object({ label: z.string(), value: z.string(), tone: tone.optional() }),
  "",
);
const Facts = def("Facts", z.object({ items: z.array(Fact.ref) }), "");
const Step = def(
  "Step",
  z.object({
    title: z.string(),
    detail: z.string().optional(),
    status: z.enum(["done", "active", "todo", "failed"]).optional(),
  }),
  "",
);
const Steps = def("Steps", z.object({ items: z.array(Step.ref) }), "");
const Callout = def(
  "Callout",
  z.object({ text: z.string(), tone: tone.optional(), title: z.string().optional() }),
  "",
);
const Series = def(
  "Series",
  z.object({ name: z.string(), values: z.array(z.number()) }),
  "one value per label",
);
const Chart = def(
  "Chart",
  z.object({
    kind: z.enum(["bar", "line"]),
    labels: z.array(z.string()),
    series: z.array(Series.ref),
    title: z.string().optional(),
  }),
  "",
);
const Code = def(
  "Code",
  z.object({ text: z.string(), language: z.string().optional() }),
  "shown verbatim",
);
const Button = def(
  "Button",
  z.object({ label: z.string(), action: action().optional() }),
  "no action drafts its label as a reply",
);
const Field = def(
  "Field",
  z.object({
    name: z.string(),
    label: z.string(),
    kind: z.enum(["text", "textarea", "select", "checkbox"]).optional(),
    options: z.array(z.string()).optional(),
    required: z.boolean().optional(),
  }),
  "options are for select",
);

const leafBlocks = [
  Text.ref,
  List.ref,
  Table.ref,
  Facts.ref,
  Steps.ref,
  Callout.ref,
  Chart.ref,
  Code.ref,
  Button.ref,
] as const;

const Tab = def("Tab", z.object({ label: z.string(), children: z.array(z.union(leafBlocks)) }), "");
const Tabs = def("Tabs", z.object({ items: z.array(Tab.ref) }), "");
const Form = def(
  "Form",
  z.object({ name: z.string(), fields: z.array(Field.ref), submitLabel: z.string().optional() }),
  "Submit drafts the answers as a reply the user reviews",
);
const Card = def(
  "Card",
  z.object({
    children: z.array(z.union([...leafBlocks, Tabs.ref, Form.ref])),
    title: z.string().optional(),
  }),
  "root container",
);

const COMPONENTS = {
  Card,
  Text,
  List,
  Table,
  Facts,
  Fact,
  Steps,
  Step,
  Callout,
  Chart,
  Series,
  Code,
  Button,
  Tabs,
  Tab,
  Form,
  Field,
} as const;

export type HubOpenUiComponentName = keyof typeof COMPONENTS;

export const HUB_OPENUI_COMPONENT_NAMES = Object.keys(
  COMPONENTS,
) as ReadonlyArray<HubOpenUiComponentName>;

export const HUB_OPENUI_ROOT = "Card";

/** Prop schemas by component name, for renderers that want the inferred prop types. */
export const HUB_OPENUI_PROPS = Object.fromEntries(
  HUB_OPENUI_COMPONENT_NAMES.map((name) => [name, COMPONENTS[name].props]),
) as { [K in HubOpenUiComponentName]: (typeof COMPONENTS)[K]["props"] };

/**
 * A library with these components and the given renderers. The server passes none (it only
 * writes the prompt); a client passes one renderer per component, so the schemas the model is
 * taught and the renderers that draw its answer cannot drift apart.
 */
export function createHubOpenUiLibrary<C>(renderers: {
  readonly [K in HubOpenUiComponentName]: C;
}): Library<C> {
  const components = HUB_OPENUI_COMPONENT_NAMES.map(
    (name): DefinedComponent<z.ZodObject, C> =>
      ({ ...COMPONENTS[name], component: renderers[name] }) as DefinedComponent<z.ZodObject, C>,
  );
  return createLibrary<C>({ root: HUB_OPENUI_ROOT, components });
}

export const hubOpenUiPromptLibrary = createHubOpenUiLibrary<null>(
  Object.fromEntries(HUB_OPENUI_COMPONENT_NAMES.map((name) => [name, NO_RENDERER])) as {
    [K in HubOpenUiComponentName]: null;
  },
);
