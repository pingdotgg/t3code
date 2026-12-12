import { use } from "react";
import { CardRegion, ReadOnlyCard } from "./CardRegions";
import type { ComponentRenderProps } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";

type Props = Record<string, unknown>;
const record = (value: unknown): value is Props =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// CommonMark inline and reference images both start with ![. Encode the opener in
// markdown display fields only, after OpenUI resolves expressions, never in form state.
function withoutMarkdownImages(props: Props, ...fields: string[]) {
  const safe = { ...props };
  for (const key of fields) {
    const text = safe[key];
    if (typeof text === "string") safe[key] = text.replaceAll("![", "&#33;&#91;");
  }
  return safe;
}

function mapItems(props: Props, change: (item: Props) => Props) {
  if (!Array.isArray(props.items)) return props;
  return {
    ...props,
    items: props.items.map((item: unknown) =>
      record(item) && record(item.props) ? { ...item, props: change(item.props) } : item,
    ),
  };
}

// Some 0.20.3 renderers consume child descriptors directly rather than calling renderNode.
function presentationProps(name: string, props: Props): Props {
  switch (name) {
    case "TextContent":
      return withoutMarkdownImages({ ...props, text: String(props.text ?? "") }, "text");
    case "MarkDownRenderer":
      return withoutMarkdownImages(props, "textMarkdown");
    case "Text":
    case "BoldText":
      return withoutMarkdownImages(props, "value", "subtext");
    case "IconText":
      return withoutMarkdownImages(props, "title", "subtitle");
    case "Callout":
    case "InlineHeader":
      return withoutMarkdownImages(props, "heading", "description");
    case "Steps":
      return mapItems(props, (item) => withoutMarkdownImages(item, "details"));
    case "OptionCards":
      return mapItems(props, (item) => withoutMarkdownImages(item, "title", "subtitle"));
    case "ContextCardBlock":
    case "VisualCardBlock":
      return mapItems(props, (item) =>
        withoutMarkdownImages({ ...item, bgImageSrc: undefined }, "body"),
      );
    case "ListBlock":
      return { ...props, variant: "number" };
    case "EntityList": {
      const row = (value: unknown) =>
        record(value) ? withoutMarkdownImages(value, "left", "right") : value;
      return {
        ...props,
        rows: Array.isArray(props.rows) ? props.rows.map(row) : [],
        header: row(props.header),
        footer: row(props.footer),
      };
    }
    default:
      return props;
  }
}

function captions(...parts: unknown[]) {
  return parts.filter((part) => typeof part === "string" && part).join(" - ");
}

export const localCatalog = {
  ...openuiLibrary,
  components: Object.fromEntries(
    Object.entries(openuiLibrary.components).map(([name, definition]) => {
      const Original = definition.component;
      function Presentation(args: ComponentRenderProps) {
        const readOnly = use(ReadOnlyCard);
        const props =
          readOnly && (name.endsWith("CardBlock") || name === "ListBlock")
            ? mapItems({ ...args.props, action: undefined }, (item) => ({
                ...item,
                action: undefined,
              }))
            : args.props;
        switch (name) {
          case "Image":
          case "ImageBlock":
          case "ImageText":
          case "ImageTextLarge":
            return <span>{captions(props.title, props.alt, props.subtitle)}</span>;
          case "ImageGallery":
            return (
              <span>
                {Array.isArray(props.images)
                  ? props.images
                      .filter(record)
                      .map((image) => captions(image.alt, image.details))
                      .join(", ")
                  : null}
              </span>
            );
          default:
            return <Original {...args} props={presentationProps(name, props)} />;
        }
      }
      function LocalComponent(args: ComponentRenderProps) {
        return (
          <CardRegion name={name} args={args}>
            <Presentation {...args} />
          </CardRegion>
        );
      }
      return [name, { ...definition, component: LocalComponent }] as const;
    }),
  ),
};

// Keep read-only content in the source tree rather than a focus-stealing body portal.
export const readOnlyCatalog = {
  ...localCatalog,
  components: {
    ...localCatalog.components,
    Modal: {
      ...openuiLibrary.components.Modal!,
      component: ({ props, renderNode }: ComponentRenderProps) => (
        <section>
          <h4>{String(props.title ?? "")}</h4>
          {renderNode(props.children)}
        </section>
      ),
    },
  },
};
