import {
  Columns2Icon,
  EllipsisIcon,
  FlaskConicalOffIcon,
  FolderTreeIcon,
  PilcrowIcon,
  TextWrapIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
} from "lucide-react";
import { T, useGT, plural, part } from "gt-react";

import { updateClientSettings } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { Separator } from "../ui/separator";
import { Toggle } from "../ui/toggle-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// The row widths below which the controls fold into the overflow menu.
const FOLD_CLASSES = {
  sm: {
    row: "hidden items-center gap-1 @sm/diff-toolbar:flex",
    menu: "flex @sm/diff-toolbar:hidden",
  },
  md: {
    row: "hidden items-center gap-1 @md/diff-toolbar:flex",
    menu: "flex @md/diff-toolbar:hidden",
  },
  "2xl": {
    row: "hidden items-center gap-1 @2xl/diff-toolbar:flex",
    menu: "flex @2xl/diff-toolbar:hidden",
  },
} as const;

/**
 * The view controls every diff surface shares: layout, wrap, whitespace, file tree and fold-all.
 * Place it inside an `@container/diff-toolbar` row: narrow rows keep the layout toggle and move
 * the rest into an overflow menu.
 * A row whose other content needs the room folds below `2xl`.
 */
export function DiffViewControls({
  diffLayout,
  wordWrap,
  onWordWrapChange,
  ignoreWhitespace,
  onIgnoreWhitespaceChange,
  hasFiles,
  foldBelow = "sm",
  fileTreeOpen,
  onFileTreeOpenChange,
  allFilesCollapsed,
  onToggleAllFiles,
  refresh,
  testFileCount = 0,
  hideTestFiles = false,
  onHideTestFilesChange,
}: {
  diffLayout: "stacked" | "split";
  wordWrap: boolean;
  onWordWrapChange: (wordWrap: boolean) => void;
  ignoreWhitespace: boolean;
  onIgnoreWhitespaceChange: (ignoreWhitespace: boolean) => void;
  /** Fold-all and the file tree only mean something once there are files. */
  hasFiles: boolean;
  foldBelow?: keyof typeof FOLD_CLASSES;
  fileTreeOpen: boolean;
  onFileTreeOpenChange: (open: boolean) => void;
  allFilesCollapsed: boolean;
  onToggleAllFiles: () => void;
  refresh?: { refreshing: boolean; onRefresh: () => void } | undefined;
  testFileCount?: number;
  hideTestFiles?: boolean;
  onHideTestFilesChange?: (hidden: boolean) => void;
}) {
  const gt = useGT();
  const setDiffLayout = (value: unknown) => {
    if (value === "stacked" || value === "split") {
      updateClientSettings({ diffLayout: value });
    }
  };

  const fold = FOLD_CLASSES[foldBelow];
  return (
    <>
      <div className={fold.row}>
        {refresh && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={refresh.refreshing ? gt`Refreshing diff` : gt`Refresh diff`}
                onClick={refresh.onRefresh}
              />
            }
            label={refresh.refreshing ? gt`Refreshing diff…` : gt`Refresh diff`}
          >
            <RefreshIcon size="sm" refreshing={refresh.refreshing} />
          </SharedTooltipTrigger>
        )}
        {hasFiles && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={allFilesCollapsed ? gt`Expand all files` : gt`Collapse all files`}
                onClick={onToggleAllFiles}
              />
            }
            label={allFilesCollapsed ? gt`Expand all files` : gt`Collapse all files`}
          >
            {allFilesCollapsed ? (
              <ChevronsUpDownIcon className="size-3.5" />
            ) : (
              <ChevronsDownUpIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        )}
      </div>
      <div className="hidden @2xs/diff-toolbar:flex">
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={diffLayout === "split" ? gt`Stacked diff view` : gt`Split diff view`}
              variant="ghost"
              size="sm"
              pressed={diffLayout === "split"}
              onPressedChange={(pressed) => setDiffLayout(pressed ? "split" : "stacked")}
            />
          }
          label={diffLayout === "split" ? gt`Stacked view` : gt`Split view`}
        >
          <Columns2Icon className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
      <div className={fold.row}>
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={wordWrap ? gt`Disable diff line wrapping` : gt`Enable diff line wrapping`}
              variant="ghost"
              size="sm"
              pressed={wordWrap}
              onPressedChange={(pressed) => onWordWrapChange(Boolean(pressed))}
            />
          }
          label={wordWrap ? gt`Disable line wrapping` : gt`Enable line wrapping`}
        >
          <TextWrapIcon className="size-3.5" />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={
                ignoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`
              }
              variant="ghost"
              size="sm"
              pressed={ignoreWhitespace}
              onPressedChange={(pressed) => onIgnoreWhitespaceChange(Boolean(pressed))}
            />
          }
          label={ignoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`}
        >
          <PilcrowIcon className="size-3.5" />
        </SharedTooltipTrigger>
        {testFileCount > 0 && onHideTestFilesChange && (
          <SharedTooltipTrigger
            render={
              <Toggle
                aria-label={gt`Hide test files`}
                variant="ghost"
                size="sm"
                pressed={hideTestFiles}
                onPressedChange={(pressed) => onHideTestFilesChange(Boolean(pressed))}
              />
            }
            label={
              hideTestFiles
                ? gt`${plural(
                    { count: testFileCount },
                    {
                      one: part`Show ${{ count: testFileCount }} hidden test file`,
                      other: part`Show ${{ count: testFileCount }} hidden test files`,
                    },
                  )}`
                : gt`Hide test files`
            }
          >
            <FlaskConicalOffIcon className="size-3.5" />
          </SharedTooltipTrigger>
        )}
        {hasFiles && <Separator orientation="vertical" className="mx-0.5 h-3.5" />}
        {hasFiles && (
          <SharedTooltipTrigger
            render={
              <Toggle
                aria-label={fileTreeOpen ? gt`Hide file tree` : gt`Show file tree`}
                variant="ghost"
                size="sm"
                pressed={fileTreeOpen}
                onPressedChange={(pressed) => onFileTreeOpenChange(Boolean(pressed))}
              />
            }
            label={fileTreeOpen ? gt`Hide file tree` : gt`Show file tree`}
          >
            <FolderTreeIcon className="size-3.5" />
          </SharedTooltipTrigger>
        )}
      </div>
      <div className={fold.menu}>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="icon-sm" variant="ghost" />}
            aria-label={gt`More diff actions`}
          >
            <EllipsisIcon className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {refresh && (
              <DropdownMenuItem disabled={refresh.refreshing} onClick={refresh.onRefresh}>
                {gt`Refresh diff`}
              </DropdownMenuItem>
            )}
            {hasFiles && (
              <DropdownMenuItem onClick={onToggleAllFiles}>
                {allFilesCollapsed ? gt`Expand all files` : gt`Collapse all files`}
              </DropdownMenuItem>
            )}
            <DropdownMenuRadioGroup value={diffLayout} onValueChange={setDiffLayout}>
              <DropdownMenuRadioItem value="stacked">{gt`Stacked view`}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="split">{gt`Split view`}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={wordWrap}
              onCheckedChange={(checked) => onWordWrapChange(Boolean(checked))}
            >
              <T>Wrap lines</T>
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={ignoreWhitespace}
              onCheckedChange={(checked) => onIgnoreWhitespaceChange(Boolean(checked))}
            >
              <T>Hide whitespace changes</T>
            </DropdownMenuCheckboxItem>
            {testFileCount > 0 && onHideTestFilesChange && (
              <DropdownMenuCheckboxItem
                checked={hideTestFiles}
                onCheckedChange={(checked) => onHideTestFilesChange(Boolean(checked))}
              >
                {gt`Hide test files`}
              </DropdownMenuCheckboxItem>
            )}
            {hasFiles && (
              <DropdownMenuCheckboxItem
                checked={fileTreeOpen}
                onCheckedChange={(checked) => onFileTreeOpenChange(Boolean(checked))}
              >
                <T>File tree</T>
              </DropdownMenuCheckboxItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}
