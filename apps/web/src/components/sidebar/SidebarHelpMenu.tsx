import { useAtomValue } from "@effect/atom-react";
import { T3_CODE_DOCS_URL, TRIAGE_CLI_COMMAND } from "@t3tools/client-runtime/help";
import { msg, T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  BugIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleQuestionMarkIcon,
  CopyIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useStartHelp } from "~/hooks/useStartHelp";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { announce } from "~/lib/announce";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import {
  helpEnvironmentIdsAtom,
  readRouteEnvironmentId,
  resolveHelpTarget,
} from "~/state/triageTarget";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { toastManager } from "../ui/toast";

export function SidebarHelpMenu({ onNavigate }: { onNavigate: () => void }) {
  const gt = useGT();
  const label = gt({ context: "button, opens the help menu" })`Help`;
  const [open, setOpen] = useState(false);
  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <Menu open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={<SidebarMenuButton aria-label={label} isActive={open} size="icon" />}
            >
              <CircleQuestionMarkIcon />
            </MenuTrigger>
          }
          label={label}
        />
        <MenuPopup side="top" align="start" className="w-84">
          <MenuItem
            render={
              <a href={T3_CODE_DOCS_URL} target="_blank" rel="noopener noreferrer">
                <HelpMenuRow
                  icon={<BookOpenIcon />}
                  title={<T>Read the docs</T>}
                  description={<T>Setup, features and troubleshooting.</T>}
                  trailing={<ArrowUpRightIcon />}
                />
              </a>
            }
          />
          <HelpThreadItems onNavigate={onNavigate} />
        </MenuPopup>
      </Menu>
    </SidebarMenuItem>
  );
}

/** Mounted only while the menu is open, so the footer does not follow every environment update. */
function HelpThreadItems({ onNavigate }: { onNavigate: () => void }) {
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const onScreen = readRouteEnvironmentId(useThreadRouteTarget());
  const helpTarget = { environments, primary, onScreen };
  const { environmentId: askEnvironmentId } = resolveHelpTarget({
    ...helpTarget,
    eligible: useAtomValue(helpEnvironmentIdsAtom("ask")),
  });
  const { target, environmentId: triageEnvironmentId } = resolveHelpTarget({
    ...helpTarget,
    eligible: useAtomValue(helpEnvironmentIdsAtom("triage")),
  });
  const startHelp = useStartHelp();
  return (
    <>
      {askEnvironmentId !== null && (
        <MenuItem
          onClick={() => {
            onNavigate();
            void startHelp(askEnvironmentId, "ask");
          }}
        >
          <HelpMenuRow
            icon={<MessageCircleQuestionIcon />}
            title={<T>Ask about T3 Code</T>}
            description={<T>Get setup help or show your agent a screenshot from another app.</T>}
            trailing={<ChevronRightIcon />}
          />
        </MenuItem>
      )}
      {triageEnvironmentId !== null && target?.serverConfig?.scratchWorkspaceRoot ? (
        <MenuItem
          onClick={() => {
            onNavigate();
            void startHelp(triageEnvironmentId, "triage");
          }}
        >
          <HelpMenuRow
            icon={<BugIcon />}
            title={<T>Debug with your agent</T>}
            description={
              <T>
                Describe a T3 Code problem in a new thread. Your agent checks the logs and helps fix
                or report it.
              </T>
            }
            trailing={<ChevronRightIcon />}
          />
        </MenuItem>
      ) : (
        <CopyTriageItem target={target} />
      )}
    </>
  );
}

function CopyTriageItem({ target }: { target: EnvironmentPresentation | null }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    },
    onCopy: () => announce(gt`Command copied`),
    onError: () =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy. Type ${{ command: TRIAGE_CLI_COMMAND }} instead.`,
      }),
  });
  const connected = target?.connection.phase === "connected";

  const command = (
    <code className="whitespace-nowrap font-mono text-foreground">{TRIAGE_CLI_COMMAND}</code>
  );
  return (
    <MenuItem closeOnClick={false} onClick={() => copyToClipboard(TRIAGE_CLI_COMMAND, undefined)}>
      <HelpMenuRow
        icon={<BugIcon />}
        title={isCopied ? <T>Command copied</T> : <T>Debug with your agent</T>}
        description={
          target === null ? (
            <T>
              No connected machine can start this. Copy <Var>{command}</Var> and run it in a
              terminal.
            </T>
          ) : connected ? (
            <T>
              Not available on <Var>{target.label}</Var>. Copy <Var>{command}</Var> and run it in a
              terminal there.
            </T>
          ) : (
            <T>
              <Var>{target.label}</Var> is not connected. Copy <Var>{command}</Var> and run it in a
              terminal there.
            </T>
          )
        }
        trailing={isCopied ? <CheckIcon /> : <CopyIcon />}
      />
    </MenuItem>
  );
}

function HelpMenuRow(props: {
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
  trailing: ReactNode;
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3 py-1.5 [&_svg]:size-4 [&_svg]:shrink-0">
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-secondary text-secondary-foreground"
      >
        {props.icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium">{props.title}</span>
        <span className="text-muted-foreground text-xs">{props.description}</span>
      </span>
      <span aria-hidden className="text-muted-foreground">
        {props.trailing}
      </span>
    </span>
  );
}
