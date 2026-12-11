import type { useGT } from "gt-react";
import type { Editor } from "@tiptap/core";
import type { Command } from "@tiptap/pm/state";
import {
  BookmarkIcon,
  Columns2Icon,
  Columns3Icon,
  FileIcon,
  FileTextIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ImageIcon,
  LinkIcon,
  ListCollapseIcon,
  ListIcon,
  ListOrderedIcon,
  ListTodoIcon,
  ListTreeIcon,
  MessageSquareIcon,
  MinusIcon,
  PanelTopIcon,
  PilcrowIcon,
  QuoteIcon,
  RefreshCcwIcon,
  SquareCodeIcon,
  Table2Icon,
  TableIcon,
  VideoIcon,
} from "lucide-react";
import type { SpaceBlockId, SpaceDatabaseBlock } from "@t2code/contracts/spaces";

import type { SpaceEditorAdapter } from "./adapter";
import { insertColumns } from "./columns/columnsCommands";
import { insertTable, insertTableOfContents } from "./tables/insertBlock";
import { insertTabs } from "./tabs/tabsCommands";
import { insertSynced } from "./synced/syncedCommands";
import { rootBlockIdAt } from "./spaceMediaDrop";
import type { SpaceMediaChoice, SpaceMediaIntake } from "./spaceMediaIntake";
import { TURN_INTO, runTurnInto, selectedBlock, type SlashItem } from "./spaceEditorSupport";

/** Block kinds the connected environment can store; the slash menu offers only these. */
export interface SpaceBlockFeatures {
  readonly tabs?: boolean;
  readonly synced?: boolean;
  readonly tableOfContents?: boolean;
  readonly tables?: boolean;
  readonly columns?: boolean;
  readonly bookmarks?: boolean;
}

/** Asks the host to create a database, then to place its block with `place`. */
export type SlashDatabaseCreate = (
  place: (content: SpaceDatabaseBlock["content"]) => boolean,
  kind?: "new" | "linked",
) => void;

interface SlashItemsContext {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  readonly editable: boolean;
  readonly run: (command: Command) => void;
  readonly onCreatePage: ((blockId: SpaceBlockId | null) => void) | undefined;
  readonly onCreateDatabase: SlashDatabaseCreate | undefined;
  readonly blockFeatures: SpaceBlockFeatures | undefined;
  /** Offers Image, PDF and Video where the page can take uploads. */
  readonly media: SpaceMediaIntake | undefined;
  /** Asks for a web address, then inserts a bookmark after the block. */
  readonly onBookmark: ((afterId: SpaceBlockId | null) => void) | undefined;
}

/** Every slash menu entry this editor can offer; the layer filters them by the typed query. */
export function spaceSlashItems(
  gt: ReturnType<typeof useGT>,
  {
    editor,
    adapter,
    editable,
    run,
    onCreatePage,
    onCreateDatabase,
    blockFeatures,
    media,
    onBookmark,
  }: SlashItemsContext,
): readonly SlashItem[] {
  const convertTo =
    (type: Parameters<SpaceEditorAdapter["convert"]>[1]) => (id: SpaceBlockId | null) => {
      if (id && selectedBlock(editor.state)?.type !== type) run(adapter.convert(id, type));
    };
  const headingTo = (level: 1 | 2 | 3) => (id: SpaceBlockId | null) => {
    const entry = TURN_INTO.find((item) => item.level === level);
    if (id && entry) runTurnInto(editor, editable, adapter, id, entry);
  };
  const pickMedia = (choice: SpaceMediaChoice) => (id: SpaceBlockId | null) => {
    const { selection, doc } = editor.state;
    const anchorId = rootBlockIdAt(doc, selection.from);
    const holder = selectedBlock(editor.state);
    media?.pick(choice, {
      anchorId,
      emptyId:
        holder?.type === "paragraph" &&
        holder.id === id &&
        holder.id === anchorId &&
        selection.$from.parent.content.size === 0
          ? holder.id
          : null,
    });
  };
  return [
    {
      label: gt`Text`,
      icon: PilcrowIcon,
      keywords: "paragraph plain",
      apply: convertTo("paragraph"),
    },
    { label: gt`Heading 1`, icon: Heading1Icon, keywords: "h1 title", apply: headingTo(1) },
    { label: gt`Heading 2`, icon: Heading2Icon, keywords: "h2 subtitle", apply: headingTo(2) },
    { label: gt`Heading 3`, icon: Heading3Icon, keywords: "h3", apply: headingTo(3) },
    {
      label: gt`Bulleted list`,
      icon: ListIcon,
      keywords: "bullet ul",
      apply: convertTo("bulleted_item"),
    },
    {
      label: gt`Numbered list`,
      icon: ListOrderedIcon,
      keywords: "ordered ol",
      apply: convertTo("numbered_item"),
    },
    {
      label: gt`To-do`,
      icon: ListTodoIcon,
      keywords: "task checkbox todo",
      apply: convertTo("todo_item"),
    },
    {
      label: gt`Toggle list`,
      icon: ListCollapseIcon,
      keywords: "toggle collapse expand disclosure",
      apply: convertTo("toggle"),
    },
    { label: gt`Quote`, icon: QuoteIcon, keywords: "blockquote", apply: convertTo("quote") },
    {
      label: gt`Callout`,
      icon: MessageSquareIcon,
      keywords: "note",
      apply: convertTo("callout"),
    },
    {
      label: gt`Code`,
      icon: SquareCodeIcon,
      keywords: "snippet",
      apply: () => run(adapter.placeBlock("code")),
    },
    {
      label: gt`Divider`,
      icon: MinusIcon,
      keywords: "separator hr line",
      apply: () => run(adapter.placeBlock("divider")),
    },
    ...(blockFeatures?.tables
      ? [
          {
            label: gt`Table`,
            icon: Table2Icon,
            keywords: "grid rows columns cells",
            apply: (id: SpaceBlockId | null) => run(insertTable(adapter, id)),
          },
        ]
      : []),
    ...(blockFeatures?.tableOfContents
      ? [
          {
            label: gt`Table of contents`,
            icon: ListTreeIcon,
            keywords: "toc outline headings contents",
            apply: (id: SpaceBlockId | null) => run(insertTableOfContents(adapter, id)),
          },
        ]
      : []),
    ...(blockFeatures?.columns
      ? [
          {
            label: gt`2 columns`,
            icon: Columns2Icon,
            keywords: "columns side by side layout",
            apply: (id: SpaceBlockId | null) => run(insertColumns(adapter, id, 2)),
          },
          {
            label: gt`3 columns`,
            icon: Columns3Icon,
            keywords: "columns side by side layout",
            apply: (id: SpaceBlockId | null) => run(insertColumns(adapter, id, 3)),
          },
        ]
      : []),
    ...(blockFeatures?.bookmarks && onBookmark
      ? [
          {
            label: gt`Bookmark`,
            icon: BookmarkIcon,
            keywords: "link card url website preview",
            apply: onBookmark,
          },
        ]
      : []),
    ...(media
      ? [
          {
            label: gt`Image`,
            icon: ImageIcon,
            keywords: "picture photo screenshot",
            apply: pickMedia("image"),
          },
          {
            label: gt`PDF`,
            icon: FileIcon,
            keywords: "pdf document",
            apply: pickMedia("pdf"),
          },
          {
            label: gt`Video`,
            icon: VideoIcon,
            keywords: "video movie clip",
            apply: pickMedia("video"),
          },
        ]
      : []),
    ...(blockFeatures?.tabs
      ? [
          {
            label: gt`Tabs`,
            icon: PanelTopIcon,
            keywords: "tabs tab sections",
            apply: (id: SpaceBlockId | null) => run(insertTabs(adapter, id)),
          },
        ]
      : []),
    ...(blockFeatures?.synced
      ? [
          {
            label: gt`Synced block`,
            icon: RefreshCcwIcon,
            keywords: "synced sync mirror",
            apply: (id: SpaceBlockId | null) => run(insertSynced(adapter, id)),
          },
        ]
      : []),
    ...(onCreatePage
      ? [
          {
            label: gt`Page`,
            icon: FileTextIcon,
            keywords: "subpage new child",
            apply: onCreatePage,
          },
        ]
      : []),
    ...(onCreateDatabase
      ? [
          {
            label: gt`Database`,
            icon: TableIcon,
            keywords: "table board grid kanban",
            apply: (id: SpaceBlockId | null) =>
              onCreateDatabase(
                (content) =>
                  editable &&
                  !editor.isDestroyed &&
                  adapter.placeDatabase(id, content)(editor.state, editor.view.dispatch),
              ),
          },
          {
            label: gt`Linked view of database`,
            icon: LinkIcon,
            keywords: "database link view existing table board",
            apply: (id: SpaceBlockId | null) =>
              onCreateDatabase(
                (content) =>
                  editable &&
                  !editor.isDestroyed &&
                  adapter.placeDatabase(id, content)(editor.state, editor.view.dispatch),
                "linked",
              ),
          },
        ]
      : []),
  ];
}
