import { useMessages, useGT, T } from "gt-react";
import { useEditorState } from "@tiptap/react";
import {
  useContext,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  BoldIcon,
  ChevronDownIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  MessageSquarePlusIcon,
  PaletteIcon,
  StrikethroughIcon,
  UnderlineIcon,
} from "lucide-react";
import { NodeSelection, type Command } from "@tiptap/pm/state";
import { SPACE_TEXT_COLORS, type SpaceBlockId } from "@t2code/contracts/spaces";
import { Input } from "~/components/ui/input";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "~/components/ui/menu";
import { Separator } from "~/components/ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { SpaceEditorAdapter } from "./adapter";
import {
  slashMatch,
  TURN_INTO,
  canTurnInto,
  runTurnInto,
  SpaceEditorWrapperContext,
  selectedBlock,
  editorCapabilities,
  runCommand,
  placeAt,
  fromNestedEditor,
  type SlashItem,
  type SpaceEditorParts,
} from "./spaceEditorSupport";
import type { SpaceCommentsController } from "./comments/commentsController";
import { spaceCommentBlockElement, spaceCommentTarget } from "./comments/commentsPlugin";
import { AskAgentBubbleButton } from "./SpaceEditorAskAgent";
import type { SpaceMediaIntake } from "./spaceMediaIntake";
import { useBookmarkInsert } from "./bookmarks/useBookmarkInsert";
import {
  spaceSlashItems,
  type SlashDatabaseCreate,
  type SpaceBlockFeatures,
} from "./spaceSlashItems";

export function BubbleLayer({
  editor,
  adapter,
  bridge,
  editable,
  comments,
  children,
}: SpaceEditorParts & {
  readonly comments?: SpaceCommentsController | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();

  const wrapper = useContext(SpaceEditorWrapperContext);
  const [linkOpen, setLinkOpen] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [turnIntoOpen, setTurnIntoOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  const bubbleState = useEditorState({
    editor,
    selector: ({ editor }) => {
      const state = editor.state;
      const caps = editorCapabilities(bridge, editable, false);
      const commentable = comments?.enabled() === true;
      if ((!caps.writable && !commentable) || state.selection instanceof NodeSelection) return null;
      const { from, to } = state.selection;
      const link = caps.writable ? adapter.linkSelection(state) : null;
      if (from === to && !link?.hasLink) return null;
      const at = placeAt(editor, wrapper, from, 320);
      if (!at) return null;
      return {
        from,
        to,
        at,
        writable: caps.writable,
        structure: caps.structure,
        selectedId: selectedBlock(state)?.id ?? null,
        link,
        commentable: commentable && spaceCommentTarget(state)?.anchor.kind === "range",
      };
    },
  });
  const run = (command: Command) => runCommand(editor, editable, command);
  const can = (command: Command) => !!bubbleState && command(editor.state);
  const visible = !!bubbleState && (focused || turnIntoOpen || colorOpen);
  const bubbleAt = visible ? bubbleState.at : null;
  const bubble = bubbleAt
    ? bubbleAt.top > 48
      ? { left: bubbleAt.left, top: bubbleAt.top - 6, transform: "translateY(-100%)" }
      : { left: bubbleAt.left, top: bubbleAt.bottom + 6 }
    : undefined;
  const link = bubbleState?.link ?? null;
  const selectedId = bubbleState?.selectedId ?? null;
  const linkKey = `${bubbleState?.from}-${bubbleState?.to}`;
  return (
    <div
      className="contents"
      onFocus={(event) => {
        if (fromNestedEditor(event)) return;
        setFocused(
          !(event.target instanceof Element && event.target.closest("[data-space-database]")),
        );
      }}
      onBlur={(event) => {
        if (fromNestedEditor(event)) return;
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {children}
      {bubble && bubbleState ? (
        <div
          className="absolute z-20 flex w-max max-w-[calc(100%-1rem)] flex-col gap-1 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
          style={bubble}
          onMouseDown={(event) => {
            if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
          }}
        >
          <div className="flex items-center gap-0.5">
            {bubbleState.writable ? (
              <>
                {(
                  [
                    ["bold", "Bold", BoldIcon],
                    ["italic", "Italic", ItalicIcon],
                    ["underline", "Underline", UnderlineIcon],
                    ["strike", "Strikethrough", StrikethroughIcon],
                    ["code", "Inline code", CodeIcon],
                  ] as const
                ).map(([mark, label, Icon]) => (
                  <ToolbarIconButton
                    key={mark}
                    label={label}
                    disabled={!can(adapter.mark(mark))}
                    onClick={() => run(adapter.mark(mark))}
                  >
                    <Icon />
                  </ToolbarIconButton>
                ))}
                <ToolbarIconButton
                  label={gt`Link`}
                  hint={gt`Select text to add a link, or place the caret inside an existing link to edit or remove it.`}
                  aria-disabled={!link}
                  onClick={() => link && setLinkOpen(linkKey)}
                >
                  <LinkIcon />
                </ToolbarIconButton>
                <Menu open={colorOpen} onOpenChange={setColorOpen}>
                  <MenuTrigger
                    render={<Button variant="ghost" size="icon-sm" aria-label={gt`Text color`} />}
                  >
                    <PaletteIcon />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {(
                      [
                        ["color", "Text color"],
                        ["highlight", "Background"],
                      ] as const
                    ).map(([style, heading]) => (
                      <MenuGroup key={style}>
                        <MenuGroupLabel>{heading}</MenuGroupLabel>
                        {[null, ...SPACE_TEXT_COLORS].map((value) => (
                          <MenuItem
                            key={value ?? "default"}
                            disabled={!can(adapter.textStyle(style, value))}
                            onClick={() => run(adapter.textStyle(style, value))}
                          >
                            <span
                              className="w-5 rounded-sm text-center font-semibold"
                              {...(value
                                ? {
                                    [style === "color"
                                      ? "data-space-color"
                                      : "data-space-highlight"]: value,
                                  }
                                : {})}
                            >
                              A
                            </span>
                            <span className="capitalize">{value ?? gt`Default`}</span>
                          </MenuItem>
                        ))}
                      </MenuGroup>
                    ))}
                  </MenuPopup>
                </Menu>
                <Separator orientation="vertical" className="mx-1 h-5" />
                <Menu open={turnIntoOpen} onOpenChange={setTurnIntoOpen}>
                  <MenuTrigger render={<Button variant="ghost" size="sm" />}>
                    <T>Turn into</T>
                    <ChevronDownIcon />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {TURN_INTO.map((entry) => (
                      <MenuItem
                        key={entry.key}
                        disabled={
                          !bubbleState.structure ||
                          !selectedId ||
                          !can((state) => canTurnInto(adapter, state, selectedId, entry))
                        }
                        onClick={() =>
                          selectedId && runTurnInto(editor, editable, adapter, selectedId, entry)
                        }
                      >
                        <entry.icon />
                        {resolve(entry.label)}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              </>
            ) : null}
            {bubbleState.commentable ? (
              <>
                {bubbleState.writable ? (
                  <Separator orientation="vertical" className="mx-1 h-5" />
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const target = spaceCommentTarget(editor.state);
                    const element =
                      target && spaceCommentBlockElement(editor.view.dom, target.blockId);
                    if (target && element) comments?.compose({ ...target, element });
                  }}
                >
                  <MessageSquarePlusIcon />
                  <T>Comment</T>
                </Button>
              </>
            ) : null}
            {bubbleState.from !== bubbleState.to ? (
              <AskAgentBubbleButton
                editor={editor}
                adapter={adapter}
                separated={bubbleState.writable || bubbleState.commentable}
              />
            ) : null}
          </div>
          {link && (linkOpen === linkKey || link.hasLink) ? (
            <LinkValue
              key={JSON.stringify([selectedId, link.from, link.to, link.href])}
              href={link.href ?? ""}
              hasLink={link.hasLink}
              focus={linkOpen === linkKey}
              adapter={adapter}
              writable
              can={can}
              run={run}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function SlashLayer({
  editor,
  adapter,
  bridge,
  editable,
  onCreatePage,
  onCreateDatabase,
  blockFeatures,
  media,
  children,
}: SpaceEditorParts & {
  readonly onCreatePage: ((blockId: SpaceBlockId | null) => void) | undefined;
  readonly onCreateDatabase?: SlashDatabaseCreate | undefined;
  readonly blockFeatures?: SpaceBlockFeatures | undefined;
  /** Offers Image, PDF and Video where the page can take uploads. */
  readonly media?: SpaceMediaIntake | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();

  const wrapper = useContext(SpaceEditorWrapperContext);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [slashSel, setSlashSel] = useState({ query: "", index: 0 });
  const slash = useEditorState({
    editor,
    selector: ({ editor }) => {
      const state = editor.state;
      if (!editorCapabilities(bridge, editable, false).structure) return null;
      const match = slashMatch(state);
      if (!match) return null;
      const at = placeAt(editor, wrapper, state.selection.from, 240);
      return {
        ...match,
        key: `${selectedBlock(state)?.id}:${match.from}`,
        menu: at ? { left: at.left, top: at.bottom + 4 } : null,
      };
    },
  });
  const run = (command: Command) => runCommand(editor, editable, command);
  const bookmark = useBookmarkInsert({ editor, adapter, editable });
  const allSlashItems = spaceSlashItems(gt, {
    editor,
    adapter,
    editable,
    run,
    onCreatePage,
    onCreateDatabase,
    blockFeatures,
    media,
    onBookmark: bookmark.open,
  });
  const slashItems = slash
    ? allSlashItems.filter((item) =>
        `${item.label} ${item.keywords}`.toLowerCase().includes(slash.query.toLowerCase()),
      )
    : [];
  const slashOpen = !!slash && dismissed !== slash.key && slashItems.length > 0;
  const slashIndex =
    slash && slashSel.query === slash.query ? Math.min(slashSel.index, slashItems.length - 1) : 0;
  const slashMenu = slashOpen ? slash.menu : null;
  const pickSlash = (item: SlashItem) => {
    if (!slash) return;
    const { from } = editor.state.selection;
    editor.view.dispatch(editor.state.tr.delete(slash.from, from));
    item.apply(selectedBlock(editor.state)?.id ?? null);
  };
  const onSlashKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (fromNestedEditor(event)) return;
    if (event.key === "/") setDismissed(null);
    if (!slashOpen || event.nativeEvent.isComposing) return;
    const count = slashItems.length;
    const step = (delta: number) =>
      setSlashSel({ query: slash.query, index: (slashIndex + delta + count) % count });
    if (event.key === "ArrowDown") step(1);
    else if (event.key === "ArrowUp") step(-1);
    else if (event.key === "Enter") pickSlash(slashItems[slashIndex]!);
    else if (event.key === "Escape") setDismissed(slash.key);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      className="contents"
      onKeyDownCapture={onSlashKey}
      onBlur={(event) => {
        if (fromNestedEditor(event)) return;
        if (slash && !event.currentTarget.contains(event.relatedTarget)) setDismissed(slash.key);
      }}
    >
      {children}
      {bookmark.popover}
      {slashMenu ? (
        <div
          role="listbox"
          aria-label={gt`Commands`}
          className="absolute z-20 max-h-72 w-60 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
          style={slashMenu}
          onMouseDown={(event) => event.preventDefault()}
        >
          {slashItems.map((item, index) => (
            <button
              key={item.label}
              type="button"
              role="option"
              aria-selected={index === slashIndex}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm aria-selected:bg-accent"
              onClick={() => pickSlash(item)}
            >
              <item.icon className="size-4 text-muted-foreground" />
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ToolbarIconButton({
  label,
  hint,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, "aria-label" | "render"> & {
  label: string;
  hint?: string | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label={label} {...props} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{hint ?? label}</TooltipPopup>
    </Tooltip>
  );
}

function LinkValue({
  href,
  hasLink,
  focus,
  adapter,
  writable,
  can,
  run,
}: {
  href: string;
  hasLink: boolean;
  focus: boolean;
  adapter: SpaceEditorAdapter;
  writable: boolean;
  can: (command: Command) => boolean;
  run: (command: Command) => void;
}) {
  const gt = useGT();

  const [value, setValue] = useState(href);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        run(adapter.setLink(value));
      }}
    >
      <label className="flex items-center gap-2">
        <T>Link URL</T>
        <Input
          autoFocus={focus}
          size="sm"
          value={value}
          disabled={!writable}
          aria-description={gt`HTTP, HTTPS or mailto links. Applies to the selected text, or the whole existing link at the caret.`}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <Button
        type="submit"
        variant="outline"
        size="sm"
        disabled={!can(adapter.setLink(value))}
        onMouseDown={(event) => event.preventDefault()}
      >
        {hasLink ? gt`Apply link` : gt`Add link`}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={!can(adapter.removeLink())}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => run(adapter.removeLink())}
      >
        <T>Remove link</T>
      </Button>
    </form>
  );
}
