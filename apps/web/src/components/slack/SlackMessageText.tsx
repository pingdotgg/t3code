import type { ReactNode } from "react";

import { parseSlackMrkdwn, type SlackMentionNames, type SlackMrkdwnNode } from "./slackMrkdwn";

function renderInline(nodes: ReadonlyArray<SlackMrkdwnNode>, keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}${index}`;
    switch (node.type) {
      case "text":
        return node.text;
      case "break":
        return <br key={key} />;
      case "link":
        return (
          <a key={key} href={node.url} target="_blank" rel="noopener noreferrer">
            {node.label}
          </a>
        );
      case "code":
      case "pre":
        return <code key={key}>{node.text}</code>;
      case "bold":
        return <strong key={key}>{renderInline(node.children, `${key}.`)}</strong>;
      case "italic":
        return <em key={key}>{renderInline(node.children, `${key}.`)}</em>;
      case "strike":
        return <s key={key}>{renderInline(node.children, `${key}.`)}</s>;
    }
  });
}

type Block =
  | { readonly kind: "paragraph"; readonly id: number; readonly nodes: SlackMrkdwnNode[] }
  | { readonly kind: "pre"; readonly id: number; readonly text: string };

function toBlocks(nodes: ReadonlyArray<SlackMrkdwnNode>): Block[] {
  const blocks: Block[] = [];
  let paragraph: SlackMrkdwnNode[] = [];
  const flush = () => {
    while (paragraph[0]?.type === "break") paragraph.shift();
    while (paragraph.at(-1)?.type === "break") paragraph.pop();
    if (paragraph.length > 0)
      blocks.push({ kind: "paragraph", id: blocks.length, nodes: paragraph });
    paragraph = [];
  };
  for (const node of nodes) {
    if (node.type === "pre") {
      flush();
      blocks.push({ kind: "pre", id: blocks.length, text: node.text });
    } else {
      paragraph.push(node);
    }
  }
  flush();
  return blocks;
}

export function SlackMessageText({
  text,
  mentionNames,
}: {
  readonly text: string;
  readonly mentionNames?: SlackMentionNames;
}) {
  const blocks = toBlocks(parseSlackMrkdwn(text, mentionNames));
  return (
    <div className="chat-markdown w-full min-w-0 [overflow-wrap:anywhere] [word-break:break-word] text-sm leading-relaxed text-foreground/[calc(90%+var(--appearance-contrast-boost)/10)]">
      {blocks.map((block) =>
        block.kind === "pre" ? (
          <pre key={block.id}>
            <code>{block.text}</code>
          </pre>
        ) : (
          <p key={block.id} dir="auto">
            {renderInline(block.nodes, `${block.id}:`)}
          </p>
        ),
      )}
    </div>
  );
}
