// oxlint-disable t3code/no-untranslated-copy -- the personal Desk fork uses English
import { useState, useRef } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Node, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  AtSignIcon,
  BoldIcon,
  BracesIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  PilcrowIcon,
  PlusIcon,
  TextQuoteIcon,
  SmileIcon,
  StrikethroughIcon,
  UnderlineIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Input } from "../ui/input";
import type { SlackTranscript } from "./slackTranscript";

export type SlackDraft = { document: JSONContent; file?: File };
type Props = {
  cardId: string;
  ready: boolean;
  onSent: () => void;
  channel: string;
  users: SlackTranscript["users"];
  initial: SlackDraft | undefined;
  suggestion: string | undefined;
  save: (draft: SlackDraft) => void;
};

const extensions = [
  Node.create({
    name: "slackMention",
    inline: true,
    group: "inline",
    atom: true,
    addAttributes: () => ({ id: { default: null }, name: { default: "" } }),
    renderText: ({ node }) => "@" + String(node.attrs.name),
    renderHTML: ({ node }) => [
      "span",
      { class: "rounded bg-primary/10 text-primary" },
      "@" + String(node.attrs.name),
    ],
  }),
  StarterKit.configure({
    heading: false,
    horizontalRule: false,
    link: { openOnClick: false, autolink: false, linkOnPaste: false },
    trailingNode: false,
  }),
];

function initialText(value: string): JSONContent {
  return {
    type: "doc",
    content: value
      .split("\n")
      .map((text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] })),
  };
}

export function SlackComposer({
  cardId,
  ready,
  onSent,
  channel,
  users,
  initial,
  suggestion,
  save,
}: Props) {
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState("");
  const [format, setFormat] = useState(true);
  const [menu, setMenu] = useState<"emoji" | "mention" | "link" | null>(null);
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | undefined>(initial?.file);
  const picker = useRef<HTMLInputElement>(null);
  const [content] = useState(() => initial?.document ?? initialText(suggestion ?? ""));
  const placeholder = "Message #" + channel;
  const editor = useEditor({
    extensions,
    content,
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": placeholder,
        "aria-multiline": "true",
        class:
          "outline-none min-h-8 max-h-[30vh] overflow-y-auto px-2.5 py-1.5 leading-5 wrap-anywhere [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ml-5 [&_blockquote]:border-l-4 [&_blockquote]:border-muted-foreground/60 [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_pre]:bg-muted [&_pre]:p-2 [&_pre]:whitespace-pre-wrap [&_a]:text-primary [&_a]:underline",
      },
    },
    onUpdate: ({ editor: current }) =>
      save({ document: current.getJSON(), ...(file ? { file } : {}) }),
  });
  if (!editor) return null;
  const send = async () => {
    if (!ready || sending || (!file && !editor.getText().trim())) return;
    if (file && file.size > 25 * 1024 * 1024) {
      setFailure("Choose a file up to 25 MB.");
      return;
    }
    const body = new FormData();
    body.set("id", cardId);
    body.set("document", JSON.stringify(editor.getJSON()));
    if (file) body.set("file", file);
    setMenu(null);
    setFailure("");
    setSending(true);
    editor.setEditable(false, false);
    try {
      const response = await fetch("/desk-api/slack/reply", {
        method: "POST",
        headers: { "x-desk-thread": "1" },
        body,
      });
      if (response.status !== 204) {
        setFailure(
          response.status === 403
            ? "Open Desk on the local server to send."
            : "Couldn’t confirm delivery. Check the thread before retrying.",
        );
        return;
      }
      save({ document: initialText("") });
      setFile(undefined);
      if (!editor.isDestroyed) editor.commands.clearContent(false);
      onSent();
    } catch {
      setFailure("Couldn’t confirm delivery. Check the thread before retrying.");
    } finally {
      if (!editor.isDestroyed) editor.setEditable(true, false);
      setSending(false);
    }
  };
  const tools = [
    {
      label: "Bold",
      icon: BoldIcon,
      mark: "bold",
      run: () => editor.chain().focus().toggleBold().run(),
    },
    {
      label: "Italic",
      icon: ItalicIcon,
      mark: "italic",
      run: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      label: "Underline",
      icon: UnderlineIcon,
      mark: "underline",
      run: () => editor.chain().focus().toggleUnderline().run(),
    },
    {
      label: "Strikethrough",
      icon: StrikethroughIcon,
      mark: "strike",
      run: () => editor.chain().focus().toggleStrike().run(),
    },
    {
      label: "Paragraph",
      icon: PilcrowIcon,
      mark: "paragraph",
      run: () => editor.chain().focus().clearNodes().run(),
    },
    {
      label: "Link",
      icon: LinkIcon,
      mark: "link",
      run: () => {
        setUrl(String(editor.getAttributes("link").href ?? ""));
        setMenu(menu === "link" ? null : "link");
      },
      divider: true,
    },
    {
      label: "Bulleted list",
      icon: ListIcon,
      mark: "bulletList",
      run: () => editor.chain().focus().toggleBulletList().run(),
      divider: true,
    },
    {
      label: "Numbered list",
      icon: ListOrderedIcon,
      mark: "orderedList",
      run: () => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      label: "Quote",
      icon: TextQuoteIcon,
      mark: "blockquote",
      run: () => editor.chain().focus().toggleBlockquote().run(),
      divider: true,
    },
    {
      label: "Inline code",
      icon: CodeIcon,
      mark: "code",
      run: () => editor.chain().focus().toggleCode().run(),
    },
    {
      label: "Code block",
      icon: BracesIcon,
      mark: "codeBlock",
      run: () => editor.chain().focus().toggleCodeBlock().run(),
    },
  ];
  const insert = (text: string) => {
    editor.chain().focus().insertContent({ type: "text", text }).run();
    setMenu(null);
  };
  const attach = (next?: File) => {
    setFile(next);
    save({ document: editor.getJSON(), ...(next ? { file: next } : {}) });
  };
  return (
    <div
      className="mx-3 mb-3 shrink-0 rounded-lg border bg-card dark:bg-muted focus-within:border-foreground/15"
      onKeyDown={(event) => {
        if (event.key === "Escape" && menu) {
          event.stopPropagation();
          setMenu(null);
          editor.commands.focus();
        }
      }}
    >
      {failure && (
        <div role="alert" className="px-3 py-2 text-xs text-destructive">
          {failure}
        </div>
      )}
      <div inert={sending}>
        {format && (
          <div
            role="toolbar"
            aria-label="Text formatting"
            className="flex items-center gap-0.5 overflow-x-auto border-b px-2 py-1.5"
          >
            {tools.map(({ label, icon: Icon, mark, run, divider }) => (
              <div key={mark} className="flex shrink-0 items-center">
                {divider && <span className="mx-1 h-3.5 w-px bg-border" />}
                <SharedTooltipTrigger
                  label={mark === "blockquote" ? "Quote · indented note" : label}
                  render={
                    <Button
                      size="icon-micro"
                      variant={
                        mark !== "paragraph" && editor.isActive(mark) ? "secondary" : "ghost-muted"
                      }
                      aria-label={label}
                      aria-pressed={editor.isActive(mark)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={run}
                    >
                      <Icon />
                    </Button>
                  }
                />
              </div>
            ))}
          </div>
        )}
        <div className="relative text-compact">
          {editor.isEmpty && !editor.isActive("blockquote") && (
            <span
              aria-hidden
              className="pointer-events-none absolute top-1.5 left-2.5 right-2 truncate leading-5 text-muted-foreground"
            >
              {placeholder}
            </span>
          )}
          <EditorContent editor={editor} />
        </div>
        {file && (
          <div className="mx-2 flex items-center gap-1 text-xs">
            <span className="truncate">{file.name}</span>
            <Button
              variant="ghost"
              size="icon-micro"
              aria-label="Remove file"
              onClick={() => attach()}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {menu === "emoji" && (
          <div className="flex flex-wrap gap-1 px-2 py-1">
            {["👍", "👀", "✅", "🙌", "❤️", "🙏", "🔥", "🚀", "🎉", "😄", "🤔", "👋"].map(
              (value) => (
                <Button variant="ghost" size="icon-xs" key={value} onClick={() => insert(value)}>
                  {value}
                </Button>
              ),
            )}
          </div>
        )}
        {menu === "mention" && (
          <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto px-2 py-1">
            {Object.entries(users).map(([id, user]) => (
              <Button
                key={id}
                size="xs"
                variant="ghost"
                onClick={() => {
                  editor
                    .chain()
                    .focus()
                    .insertContent([
                      { type: "slackMention", attrs: { id, name: user.name } },
                      { type: "text", text: " " },
                    ])
                    .run();
                  setMenu(null);
                }}
              >
                @{user.name}
              </Button>
            ))}
            {!Object.keys(users).length && (
              <span className="text-xs text-muted-foreground">No participants available</span>
            )}
          </div>
        )}
        {menu === "link" && (
          <form
            className="flex items-center gap-2 px-2 py-1"
            onSubmit={(event) => {
              event.preventDefault();
              const href = url.trim();
              if (!/^https?:\/\//i.test(href) || !URL.canParse(href)) return;
              const chain = editor.chain().focus().extendMarkRange("link");
              if (editor.state.selection.empty && !editor.isActive("link"))
                chain
                  .insertContent({
                    type: "text",
                    text: href,
                    marks: [{ type: "link", attrs: { href } }],
                  })
                  .run();
              else chain.setLink({ href }).run();
              setMenu(null);
            }}
          >
            <Input
              aria-label="Link URL"
              type="url"
              required
              placeholder="https://"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
            <Button size="xs" type="submit">
              Apply
            </Button>
            {editor.isActive("link") && (
              <Button
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => {
                  editor.chain().focus().extendMarkRange("link").unsetLink().run();
                  setMenu(null);
                }}
              >
                Remove
              </Button>
            )}
          </form>
        )}
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            hidden
            ref={picker}
            type="file"
            onChange={(event) => {
              const selected = event.target.files?.[0];
              if (selected) attach(selected);
              event.target.value = "";
            }}
          />
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label="Attach file to draft"
            onClick={() => picker.current?.click()}
          >
            <PlusIcon />
          </Button>
          <Button
            size="micro"
            variant="ghost-muted"
            aria-label="Toggle formatting"
            aria-pressed={format}
            onClick={() => setFormat(!format)}
          >
            Aa
          </Button>
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label="Emoji"
            aria-expanded={menu === "emoji"}
            onClick={() => setMenu(menu === "emoji" ? null : "emoji")}
          >
            <SmileIcon />
          </Button>
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label="Mention"
            aria-expanded={menu === "mention"}
            onClick={() => setMenu(menu === "mention" ? null : "mention")}
          >
            <AtSignIcon />
          </Button>
          <div className="ml-auto">
            <Button
              size="xs"
              type="button"
              disabled={!ready || sending || (!file && !editor.getText().trim())}
              onClick={(event) => {
                if (event.isTrusted) void send();
              }}
            >
              {sending ? "Sending…" : "Send"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
