import type {
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryRef,
  GitHistoryRepository,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { clipboardNavigator } from "~/hooks/useCopyToClipboard";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator } from "../ui/menu";
import { toastManager } from "../ui/toast";
import type { GitDialogRequest } from "./BranchActionDialogs";
import { formatUnapprovedHooksLabels } from "./CommitActionDialogs";

export interface BranchContextState {
  readonly ref: GitHistoryRef;
  readonly shortName: string;
  readonly isCurrent: boolean;
  readonly x: number;
  readonly y: number;
}

export function BranchContextMenu(props: {
  readonly state: BranchContextState | null;
  readonly repository: GitHistoryRepository;
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}) {
  const gt = useGT();
  const { state, canMutate, pending } = props;
  const anchor = state
    ? {
        getBoundingClientRect: () =>
          DOMRect.fromRect({ x: state.x, y: state.y, width: 0, height: 0 }),
      }
    : undefined;

  const copyName = () => {
    if (!state) return;
    void clipboardNavigator().clipboard?.writeText(state.shortName);
    toastManager.add({
      type: "success",
      title: gt("Copied {name}", { name: state.shortName }),
    });
  };

  return (
    <Menu
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {state ? (
        <MenuPopup anchor={anchor} align="start">
          {canMutate ? (
            <BranchMutationItems
              state={state}
              pending={pending}
              runMutation={props.runMutation}
              onOpenDialog={props.onOpenDialog}
            />
          ) : null}
          <MenuItem onClick={copyName}>
            <MenuItemLabel>{gt("Copy Branch / Tag Name")}</MenuItemLabel>
          </MenuItem>
        </MenuPopup>
      ) : null}
    </Menu>
  );
}

function BranchMutationItems(props: {
  readonly state: BranchContextState;
  readonly pending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}) {
  const gt = useGT();
  const { state, pending } = props;
  return (
    <>
      <MenuItem
        disabled={pending || state.isCurrent}
        onClick={() => {
          if (state.ref.kind === "tag" || state.ref.kind === "remote") {
            props.onOpenDialog({
              kind: "checkoutDetached",
              sha: state.ref.sha,
              subject: state.shortName,
            });
          } else {
            void props.runMutation({ kind: "checkout", ref: state.shortName });
          }
        }}
      >
        <MenuItemLabel>{gt("Checkout")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() =>
          props.onOpenDialog({
            kind: "createBranch",
            startPoint: state.ref.name,
            startLabel: state.shortName,
          })
        }
      >
        <MenuItemLabel>{gt("New Branch from {name}…", { name: state.shortName })}</MenuItemLabel>
      </MenuItem>
      {!state.isCurrent ? (
        <>
          <MenuItem
            disabled={pending}
            onClick={() => void props.runMutation({ kind: "merge", ref: state.shortName })}
          >
            <MenuItemLabel>{gt("Merge into Current")}</MenuItemLabel>
          </MenuItem>
          <MenuItem
            disabled={pending}
            onClick={() => void props.runMutation({ kind: "rebase", ref: state.shortName })}
          >
            <MenuItemLabel>{gt("Rebase Current onto Selected")}</MenuItemLabel>
          </MenuItem>
        </>
      ) : null}
      {state.ref.kind === "local" ? (
        <LocalBranchSyncItems
          state={state}
          pending={pending}
          runMutation={props.runMutation}
          onOpenDialog={props.onOpenDialog}
        />
      ) : null}
      <MenuSeparator />
      <MenuItem
        disabled={pending || state.isCurrent}
        onClick={() =>
          props.onOpenDialog({
            kind: "deleteRef",
            refName: state.ref.name,
            shortName: state.shortName,
            refKind: state.ref.kind,
            upstream: state.ref.upstream,
          })
        }
      >
        <MenuItemLabel>{gt("Delete…")}</MenuItemLabel>
      </MenuItem>
      <MenuSeparator />
    </>
  );
}

function LocalBranchSyncItems(props: {
  readonly state: BranchContextState;
  readonly pending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}) {
  const gt = useGT();
  const { state, pending } = props;
  const upstream = state.ref.upstream ?? null;
  const slash = upstream ? upstream.indexOf("/") : -1;
  const upstreamRemote = slash > 0 && upstream ? upstream.slice(0, slash) : undefined;

  return (
    <>
      <MenuSeparator />
      <MenuItem
        disabled={pending || (!state.isCurrent && !upstreamRemote)}
        onClick={() =>
          void props.runMutation(
            state.isCurrent
              ? { kind: "pull" }
              : {
                  kind: "pull",
                  ...(upstreamRemote ? { remote: upstreamRemote } : {}),
                  branch: state.shortName,
                },
          )
        }
      >
        <MenuItemLabel>{gt("Update / Pull")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() => {
          void props
            .runMutation({
              kind: "push",
              ...(upstreamRemote ? { remote: upstreamRemote } : {}),
              branch: state.shortName,
              ...(!upstream ? { setUpstream: true } : {}),
            })
            .then((res) => {
              if (res?.status === "push_hooks_unapproved" && res.unapprovedPushHooks) {
                props.onOpenDialog({
                  kind: "pushHooksConfirm",
                  ...(upstreamRemote ? { remote: upstreamRemote } : {}),
                  branch: state.shortName,
                  setUpstream: !upstream,
                  hooks: formatUnapprovedHooksLabels(res.unapprovedPushHooks),
                  digest: res.unapprovedPushHooks.digest,
                });
              }
            });
        }}
      >
        <MenuItemLabel>{gt("Push…")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() => props.onOpenDialog({ kind: "renameBranch", oldName: state.shortName })}
      >
        <MenuItemLabel>{gt("Rename…")}</MenuItemLabel>
      </MenuItem>
    </>
  );
}
