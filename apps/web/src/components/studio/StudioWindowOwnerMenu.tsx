import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import { Link2Icon, Share2Icon } from "lucide-react";
import { useState } from "react";

import { readThreadShell, useThreadShell } from "~/state/entities";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { StudioThreadPicker } from "./StudioShareMenu";
import { studioThreadCandidates } from "./studioSharing";
import { useStudioWindowOwnerStore } from "./studioWindowOwner";

/**
 * Which thread a dedicated Studio window is used with: that thread's agents, and those of the
 * threads it is shared with, can drive it. Only the user sets it, here or by opening the window
 * from a thread's Studio.
 */
export function StudioWindowOwnerMenu(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const owner = useStudioWindowOwnerStore((state) => state.owner);
  const sharedWith = useStudioWindowOwnerStore((state) => state.sharedWith);
  const setOwner = useStudioWindowOwnerStore((state) => state.setOwner);
  const share = useStudioWindowOwnerStore((state) => state.share);
  const unshare = useStudioWindowOwnerStore((state) => state.unshare);
  const ownerShell = useThreadShell(owner === null ? null : { environmentId, threadId: owner });
  const [candidates, setCandidates] = useState<ReadonlyArray<EnvironmentThreadShell>>([]);
  const titleOf = (threadId: ThreadId) =>
    readThreadShell({ environmentId, threadId })?.title ?? threadId;
  const listCandidates = (exclude: ReadonlyArray<ThreadId>) =>
    setCandidates(studioThreadCandidates(environmentId, exclude));

  if (owner === null) {
    return (
      <Menu onOpenChange={(open) => open && listCandidates([])}>
        <MenuTrigger render={<Button variant="ghost" size="sm" />}>
          <Link2Icon />
          <T>Use with thread…</T>
        </MenuTrigger>
        <MenuPopup align="end">
          <StudioThreadPicker candidates={candidates} onPick={(ref) => setOwner(ref.threadId)} />
        </MenuPopup>
      </Menu>
    );
  }

  const ownerTitle = ownerShell?.title ?? owner;
  return (
    <>
      <span className="max-w-60 truncate text-muted-foreground text-xs" dir="auto">
        <T>
          Used with <Var>{ownerTitle}</Var>
        </T>
      </span>
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost" size="icon-sm" aria-label={gt`Share Studio window`} />}
        >
          <Share2Icon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <T>
                Owner: <Var>{ownerTitle}</Var>
              </T>
            </MenuGroupLabel>
            <MenuSub onOpenChange={(open) => open && listCandidates([owner, ...sharedWith])}>
              <MenuSubTrigger>
                <T>Share with thread…</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                <StudioThreadPicker candidates={candidates} onPick={(ref) => share(ref.threadId)} />
              </MenuSubPopup>
            </MenuSub>
          </MenuGroup>
          {sharedWith.length > 0 ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Shared with</T>
                </MenuGroupLabel>
                {sharedWith.map((threadId) => (
                  <MenuItem key={threadId} onClick={() => unshare(threadId)}>
                    <T>
                      Stop sharing with <Var>{titleOf(threadId)}</Var>
                    </T>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          ) : null}
          <MenuSeparator />
          <MenuSub onOpenChange={(open) => open && listCandidates([owner])}>
            <MenuSubTrigger>
              <T>Use with another thread…</T>
            </MenuSubTrigger>
            <MenuSubPopup>
              <StudioThreadPicker
                candidates={candidates}
                onPick={(ref) => setOwner(ref.threadId)}
              />
            </MenuSubPopup>
          </MenuSub>
          <MenuItem onClick={() => setOwner(null)}>
            <T>
              Stop using with <Var>{ownerTitle}</Var>
            </T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}
