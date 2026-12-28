import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { foldSearchText } from "@t3tools/shared/path";
import { T, useGT, Var } from "gt-react";
import { Share2Icon } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useRightPanelStore } from "~/rightPanelStore";
import { readThreadShell, useThreadShell } from "~/state/entities";
import { textDirection } from "~/textDirection";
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
import {
  shareStudioTab,
  studioScopeSharedWith,
  studioShareCandidates,
  studioTabOfScope,
  stopSharingStudioTab,
} from "./studioSharing";

/** A searchable list of threads to pick from, inside a menu. */
export function StudioThreadPicker(props: {
  readonly candidates: ReadonlyArray<EnvironmentThreadShell>;
  readonly onPick: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const needle = foldSearchText(filter.trim());
  const shown = props.candidates.filter(
    (shell) => needle === "" || foldSearchText(shell.title).includes(needle),
  );
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        dir={textDirection(filter) ?? "auto"}
        value={filter}
        onChange={(event) => setFilter(event.currentTarget.value)}
        placeholder={gt`Find a thread`}
        aria-label={gt`Find a thread`}
      />
      <MenuPrimitive.List>
        {shown.length === 0 ? (
          <MenuItem disabled>
            <T>No other threads in this environment</T>
          </MenuItem>
        ) : null}
        {shown.map((shell) => (
          <MenuItem
            key={shell.id}
            onClick={() => props.onPick({ environmentId: shell.environmentId, threadId: shell.id })}
          >
            <span className="truncate" dir="auto">
              {shell.title}
            </span>
          </MenuItem>
        ))}
      </MenuPrimitive.List>
    </>
  );
}

/**
 * Who a Studio tab belongs to, and sharing it with other threads: the owner shares it or stops
 * sharing it; a thread it is shared with sees the owner and can take it out of its own panel.
 */
export function StudioShareMenu(props: {
  readonly scope: string;
  readonly viewer: ScopedThreadRef;
}) {
  const { scope, viewer } = props;
  const gt = useGT();
  const tab = studioTabOfScope(scope);
  const ownerShell = useThreadShell(tab?.owner ?? null);
  const sharedKeys = useRightPanelStore(
    useShallow((state) =>
      studioScopeSharedWith(state.byThreadKey, scope).map((ref) => scopedThreadKey(ref)),
    ),
  );
  const [candidates, setCandidates] = useState<ReadonlyArray<EnvironmentThreadShell>>([]);
  if (tab === null) return null;
  const ownsTab = scopedThreadKey(tab.owner) === scopedThreadKey(viewer);
  const ownerTitle = ownerShell?.title ?? gt`another thread`;
  const sharedWith = sharedKeys.flatMap((key) => {
    const ref = parseScopedThreadKey(key);
    return ref ? [ref] : [];
  });

  return (
    <>
      {ownsTab ? null : (
        <span className="max-w-40 truncate text-muted-foreground text-xs" dir="auto">
          <T>
            From <Var>{ownerTitle}</Var>
          </T>
        </span>
      )}
      <Menu
        onOpenChange={(open) => {
          if (open) setCandidates(studioShareCandidates(tab.owner, sharedWith));
        }}
      >
        <MenuTrigger
          render={<Button variant="ghost" size="icon-sm" aria-label={gt`Share Studio tab`} />}
        >
          <Share2Icon />
        </MenuTrigger>
        <MenuPopup align="end">
          {ownsTab ? (
            <>
              <MenuSub>
                <MenuSubTrigger>
                  <T>Share with thread…</T>
                </MenuSubTrigger>
                <MenuSubPopup>
                  <StudioThreadPicker
                    candidates={candidates}
                    onPick={(target) => shareStudioTab(scope, target)}
                  />
                </MenuSubPopup>
              </MenuSub>
              {sharedWith.length > 0 ? (
                <>
                  <MenuSeparator />
                  <MenuGroup>
                    <MenuGroupLabel>
                      <T>Shared with</T>
                    </MenuGroupLabel>
                    {sharedWith.map((ref) => (
                      <MenuItem key={ref.threadId} onClick={() => stopSharingStudioTab(scope, ref)}>
                        <T>
                          Stop sharing with <Var>{readThreadShell(ref)?.title ?? ref.threadId}</Var>
                        </T>
                      </MenuItem>
                    ))}
                  </MenuGroup>
                </>
              ) : null}
            </>
          ) : (
            <MenuGroup>
              <MenuGroupLabel>
                <T>
                  Shared from <Var>{ownerTitle}</Var>
                </T>
              </MenuGroupLabel>
              <MenuItem onClick={() => stopSharingStudioTab(scope, viewer)}>
                <T>Stop sharing with this thread</T>
              </MenuItem>
            </MenuGroup>
          )}
        </MenuPopup>
      </Menu>
    </>
  );
}
