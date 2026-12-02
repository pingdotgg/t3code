/* oxlint-disable react/no-array-index-key -- preview leaf content never reorders or holds state */
/**
 * Optional Markdown editor field for bot MEMORY.md on mobile (behind
 * botMemoryMarkdownEditorEnabled). Purely a local editing surface wired to the
 * existing form.memory string: no fetching, no autosave, no remote images, and
 * switching tabs never rewrites the text.
 */
import { useMemo, useState } from "react";
import { T, useGT } from "gt-react-native";
import { TextInput as RNTextInput, View } from "react-native";
import {
  parseMarkdownMemoryDoc,
  parseMarkdownMemoryInline,
  parseMarkdownMemoryListItems,
  parseMarkdownMemoryTable,
  type MarkdownMemoryBlock,
  type MarkdownMemoryInlineSpan,
} from "@t3tools/client-runtime/markdown-memory-doc";

import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";

function InlineSpans({ spans }: { readonly spans: ReadonlyArray<MarkdownMemoryInlineSpan> }) {
  const gt = useGT();
  return (
    <>
      {spans.map((span, index) => {
        switch (span.type) {
          case "bold":
            return (
              <Text key={index} className="font-bold">
                {span.text}
              </Text>
            );
          case "italic":
            return (
              <Text key={index} className="italic">
                {span.text}
              </Text>
            );
          case "code":
            return (
              <Text key={index} className="font-mono text-xs">
                {span.text}
              </Text>
            );
          case "strike":
            return (
              <Text key={index} className="line-through">
                {span.text}
              </Text>
            );
          case "link":
            return (
              <Text key={index} className="text-accent-foreground underline">
                {span.text}
              </Text>
            );
          case "imagePlaceholder":
            return (
              <Text key={index} className="text-foreground-muted">
                {gt("[Image: {alt}]", { alt: span.alt })}
              </Text>
            );
          default:
            return <Text key={index}>{span.text}</Text>;
        }
      })}
    </>
  );
}

function InlineText({ text }: { readonly text: string }) {
  return <InlineSpans spans={parseMarkdownMemoryInline(text)} />;
}

function MobileBlockPreview({ block }: { readonly block: MarkdownMemoryBlock }) {
  const gt = useGT();
  switch (block.kind) {
    case "frontmatter":
      return (
        <View className="rounded border border-border-subtle px-2 py-1">
          <Text textRole="footnote" className="text-foreground-muted">
            {gt("Front matter")}
          </Text>
          <Text className="font-mono text-xs text-foreground-muted">{block.raw.trim()}</Text>
        </View>
      );
    case "heading": {
      const text = block.raw.trim().replace(/^#{1,6}\s+/, "");
      const level = block.level ?? 1;
      return (
        <Text className={level <= 1 ? "text-lg font-bold" : "text-base font-bold"}>
          <InlineText text={text} />
        </Text>
      );
    }
    case "code":
    case "html":
      return (
        <View className="rounded bg-background-subtle px-2 py-1">
          <Text className="font-mono text-xs">{block.raw.trim()}</Text>
        </View>
      );
    case "table": {
      const table = parseMarkdownMemoryTable(block.raw);
      if (table === null) {
        return <Text className="font-mono text-xs">{block.raw}</Text>;
      }
      return (
        <View className="gap-1">
          <View className="flex-row gap-2 border-b border-border-subtle pb-0.5">
            {table.headers.map((header, index) => (
              <Text key={index} className="flex-1 text-xs font-bold">
                <InlineText text={header} />
              </Text>
            ))}
          </View>
          {table.rows.map((row, rowIndex) => (
            <View key={rowIndex} className="flex-row gap-2">
              {row.map((cell, cellIndex) => (
                <Text key={cellIndex} className="flex-1 text-xs">
                  <InlineText text={cell} />
                </Text>
              ))}
            </View>
          ))}
        </View>
      );
    }
    case "list": {
      const items = parseMarkdownMemoryListItems(block.raw);
      return (
        <View className="gap-0.5">
          {items.map((item) => (
            <Text key={item.lineIndex} className="text-sm" style={{ paddingLeft: item.indent * 4 }}>
              {item.checked !== undefined
                ? item.checked
                  ? "\u2611 "
                  : "\u2610 "
                : /\d/.test(item.marker)
                  ? `${item.marker} `
                  : "\u2022 "}
              <InlineText text={item.text} />
            </Text>
          ))}
        </View>
      );
    }
    case "blockquote":
      return (
        <View className="border-l-2 border-border-subtle pl-2">
          <Text className="text-sm text-foreground-muted">
            {block.raw.trim().replace(/^\s*>\s?/gm, "")}
          </Text>
        </View>
      );
    case "hr":
      return <View className="h-px bg-border-subtle" />;
    default:
      return (
        <Text className="text-sm">
          <InlineText text={block.raw.trim()} />
        </Text>
      );
  }
}

export function BotMemoryMarkdownField(props: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly borderTop?: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<"source" | "preview">("source");
  // Derived purely from the current value; parsing never writes back, so
  // switching modes can never mutate the memory text.
  const doc = useMemo(() => parseMarkdownMemoryDoc(props.value), [props.value]);

  return (
    <View
      className={
        props.borderTop ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
      }
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <SegmentedControl
        size="compact"
        options={[
          { value: "source", label: gt("Source") },
          { value: "preview", label: gt("Preview") },
        ]}
        selected={mode}
        onSelect={setMode}
      />
      {mode === "source" ? (
        <RNTextInput
          value={props.value}
          placeholder={props.placeholder}
          multiline
          editable={!props.disabled}
          className="font-mono text-sm text-foreground"
          onChangeText={props.onChange}
        />
      ) : (
        <View className="gap-2 py-1">
          {doc.blocks.length === 0 ? (
            <Text className="text-sm text-foreground-muted">
              <T>Nothing to preview.</T>
            </Text>
          ) : null}
          {doc.blocks.map((block) => (
            <MobileBlockPreview key={block.id} block={block} />
          ))}
        </View>
      )}
    </View>
  );
}
