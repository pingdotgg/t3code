import type { EnvironmentId, ServerProviderPlugin } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon, PaperclipIcon, PlusIcon, PuzzleIcon } from "lucide-react";
import { type RefObject, useRef, useState } from "react";

import { useComposerPathSearch } from "~/state/queries";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { useComposerMenuProps } from "./composerEventScope";

export function ComposerAddMenu(props: {
  readonly composerAnchor: RefObject<HTMLDivElement | null> | undefined;
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly plugins: ReadonlyArray<ServerProviderPlugin>;
  readonly attachFiles: ((files: File[]) => Promise<boolean>) | null;
  readonly onFolder: (path: string) => void;
  readonly onPlugin: (plugin: ServerProviderPlugin) => void;
  readonly focusComposer: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const floatingLayer = useComposerMenuProps();
  const fileInput = useRef<HTMLInputElement>(null);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [query, setQuery] = useState("");
  const folders = useComposerPathSearch(
    {
      environmentId: props.environmentId,
      cwd: foldersOpen ? props.cwd : null,
      query: foldersOpen ? query : null,
      kind: "directory",
    },
    messages,
  );

  return (
    <>
      {props.attachFiles && (
        <input
          ref={fileInput}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void props.attachFiles?.(files).then((inserted) => {
              if (!inserted) props.focusComposer();
            });
          }}
        />
      )}
      <Menu>
        <MenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={gt("Add")} />}>
          <PlusIcon />
        </MenuTrigger>
        <MenuPopup
          {...floatingLayer}
          anchor={props.composerAnchor}
          side="top"
          align="start"
          collisionAvoidance={props.composerAnchor ? { side: "none", align: "none" } : undefined}
          className={props.composerAnchor ? "w-(--anchor-width) min-w-0 max-w-none" : "w-72"}
        >
          <MenuGroup>
            <MenuGroupLabel>
              <T>Files and folders</T>
            </MenuGroupLabel>
            {props.attachFiles && (
              <MenuItem onClick={() => fileInput.current?.click()}>
                <PaperclipIcon />
                <T>Attach files</T>
              </MenuItem>
            )}
            {props.cwd !== null && (
              <MenuSub
                open={foldersOpen}
                onOpenChange={(open) => {
                  setFoldersOpen(open);
                  if (!open) setQuery("");
                }}
              >
                <MenuSubTrigger>
                  <FolderIcon />
                  <T>Reference a folder</T>
                </MenuSubTrigger>
                <MenuSubPopup {...floatingLayer} className="w-64">
                  <MenuSearchInput
                    aria-label={gt("Search workspace folders")}
                    placeholder={gt("Search workspace folders")}
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                    busy={folders.isPending}
                  />
                  {folders.isPending || folders.error ? (
                    <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
                      {folders.error ?? gt("Searching…")}
                    </p>
                  ) : folders.entries.length === 0 ? (
                    <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
                      <T>No folders found</T>
                    </p>
                  ) : (
                    folders.entries.map(({ path }) => (
                      <MenuItem key={path} onClick={() => props.onFolder(path)} title={path}>
                        <FolderIcon />
                        <span className="truncate">{path}</span>
                      </MenuItem>
                    ))
                  )}
                </MenuSubPopup>
              </MenuSub>
            )}
          </MenuGroup>
          {props.plugins.length > 0 && (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Plugins</T>
                </MenuGroupLabel>
                {props.plugins.map((plugin) => (
                  <MenuItem key={plugin.id} onClick={() => props.onPlugin(plugin)}>
                    {plugin.iconUrl ? (
                      <img
                        src={plugin.iconUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="size-4 shrink-0 rounded-sm object-contain"
                      />
                    ) : (
                      <PuzzleIcon />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{plugin.displayName}</span>
                      {plugin.description && (
                        <span className="block truncate text-xs text-muted-foreground">
                          {plugin.description}
                        </span>
                      )}
                    </span>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          )}
        </MenuPopup>
      </Menu>
    </>
  );
}
