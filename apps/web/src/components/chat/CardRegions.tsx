import type { ComponentRenderProps } from "@openuidev/react-lang";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@openuidev/react-ui/Accordion";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@openuidev/react-ui/Tabs";
import { T } from "gt-react";
import { createContext, use, useState, type ReactNode } from "react";
import { registerCardDisclosure } from "~/lib/cardRegions";

// Descriptors are consumed by a parent renderer, not mounted as components.
export const cardCatalogCoverage = {
  descriptor:
    "Col Series Slice ScatterSeries Point SelectItem CheckBoxItem RadioItem SwitchItem ChipItem OptionCard TabItem AccordionItem StepsItem ListItem SnippetCardItem OverviewCardItem ContextCardItem CompositeCardItem VisualCardItem",
  content:
    "Card CardHeader TextContent MarkDownRenderer Callout TextCallout Image ImageBlock ImageGallery CodeBlock InlineHeader Form FormControl Label Stack Steps Carousel Separator TagBlock Tag Icon EntityList ListBlock Text BoldText IconText ImageText ImageTextLarge MetricIndicatorInline MetricIndicatorWithStrikethrough SnippetCardBlock OverviewCardBlock ContextCardBlock CompositeCardBlock VisualCardBlock Modal",
  disclosure: "Tabs Accordion",
  data: "Table BarChart LineChart AreaChart RadarChart HorizontalBarChart PieChart RadialChart SingleStackedBarChart ScatterChart",
  choice: "Select CheckBoxGroup RadioGroup SwitchGroup Chips OptionCards",
  control: "Input TextArea EditableTable DatePicker Slider Button Buttons IconButton",
};
const policy = new Map(
  Object.entries(cardCatalogCoverage).flatMap(([type, names]) =>
    names.split(" ").map((name) => [name, type] as const),
  ),
);
const Path = createContext("");
export const ReadOnlyCard = createContext(false);

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  if (!value || typeof value !== "object") return {};
  const record = value as Fields;
  return record.type === "element" && record.props && typeof record.props === "object"
    ? (record.props as Fields)
    : record;
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function text(value: unknown) {
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

// Only presentation values. Never dump props, action payloads, input state or media URLs.
function values(name: string, props: Fields) {
  if (policy.get(name) === "choice")
    return list(props.items)
      .map(fields)
      .map((item) => [text(item.title ?? item.label), text(item.subtitle ?? item.description)]);
  if (name === "Table")
    return list(props.columns)
      .map(fields)
      .flatMap((column) =>
        list(column.data).map((cell, row) => [String(row + 1), text(column.label), text(cell)]),
      );
  if (name === "ScatterChart")
    return list(props.datasets)
      .map(fields)
      .flatMap((set) =>
        list(set.points)
          .map(fields)
          .map((point) => [
            text(set.name),
            `x: ${text(point.x)}`,
            `y: ${text(point.y)}`,
            point.z == null ? "" : `z: ${text(point.z)}`,
          ]),
      );
  const labels = list(props.labels);
  const series = list(props.series);
  if (Array.isArray(series[0]))
    return series.flatMap((row) =>
      list(row)
        .slice(1)
        .map((value, i) => [text(list(row)[0]), text(labels[i + 1]), text(value)]),
    );
  if (series.length)
    return series
      .map(fields)
      .flatMap((item) =>
        list(item.values).map((value, i) => [
          text(labels[i]),
          text(item.category),
          value === null ? "null" : text(value),
        ]),
      );
  return labels.map((label, i) => [
    text(fields(label).category ?? label),
    text(fields(label).value ?? list(props.values)[i]),
  ]);
}

function CardValues({ name, props, region }: { name: string; props: Fields; region: string }) {
  const [open, setOpen] = useState(false);
  const prefix = `${region}/value:`;
  const rows = open
    ? values(name, props).map((row, index) => ({
        id: `${prefix}${index}`,
        label: row.filter(Boolean).join(": "),
      }))
    : [];
  return (
    <details
      className="min-w-0 text-sm"
      data-card-disclosure=""
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      ref={registerCardDisclosure((target) => {
        if (open || !target.startsWith(prefix)) return false;
        setOpen(true);
        return true;
      })}
    >
      <summary className="cursor-pointer text-xs text-muted-foreground">
        <T>Details</T>
      </summary>
      <ul className="max-h-64 overflow-auto py-1">
        {rows.map(
          ({ id, label }) =>
            label && (
              <li key={id} className="wrap-anywhere select-text" data-citation-region={id}>
                {label}
              </li>
            ),
        )}
      </ul>
    </details>
  );
}

function CardDisclosure({
  name,
  region,
  args,
}: {
  name: string;
  region: string;
  args: ComponentRenderProps;
}) {
  const items = list(args.props.items)
    .map(fields)
    .filter((item) => typeof item.value === "string");
  const [selected, setSelected] = useState<string | null>(null);
  const active = selected ?? text(items[0]?.value);
  const path = (item: Fields) =>
    `${region}/${text(item.value).replaceAll("%", "%25").replaceAll("/", "%2F")}/`;
  const content = (item: Fields) => <Path value={path(item)}>{args.renderNode(item.content)}</Path>;
  return (
    <div
      data-card-disclosure=""
      data-citation-region={region}
      ref={registerCardDisclosure((target) => {
        const item = items.find((item) => target.startsWith(path(item)));
        if (!item || item.value === active) return false;
        setSelected(text(item.value));
        return true;
      })}
    >
      {name === "Tabs" ? (
        <Tabs value={active} onValueChange={setSelected}>
          <TabsList>
            {items.map((item) => (
              <TabsTrigger
                key={text(item.value)}
                value={text(item.value)}
                text={text(item.trigger)}
              />
            ))}
          </TabsList>
          {items.map((item) => (
            <TabsContent key={text(item.value)} value={text(item.value)}>
              {content(item)}
            </TabsContent>
          ))}
        </Tabs>
      ) : (
        <Accordion type="single" collapsible value={active} onValueChange={setSelected}>
          {items.map((item) => (
            <AccordionItem key={text(item.value)} value={text(item.value)}>
              <AccordionTrigger text={text(item.trigger)} />
              <AccordionContent>{content(item)}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      )}
    </div>
  );
}

export function CardRegion({
  name,
  args,
  children,
}: {
  name: string;
  args: ComponentRenderProps;
  children: ReactNode;
}) {
  const path = use(Path);
  const readOnly = use(ReadOnlyCard);
  const kind = policy.get(name);
  const id = args.bindSource?.()["data-openui-source"] ?? args.statementId;
  const region = `${path}${name}:${id}`;
  if (kind === "disclosure") return <CardDisclosure name={name} region={region} args={args} />;
  return (
    <>
      <div
        className="contents"
        data-citation-region={id ? region : undefined}
        inert={readOnly && (kind === "control" || kind === "choice" || !kind)}
      >
        {children}
      </div>
      {(kind === "data" || kind === "choice") && (
        <CardValues region={region} name={name} props={args.props} />
      )}
    </>
  );
}
