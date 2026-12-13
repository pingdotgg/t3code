/*
 * Fork footer account row (Ajay's fork): avatar, name and settings gear as one button that
 * opens Settings (Ajay, 2026-12-13: "the whole profile icon name and setting button should be
 * one area"). Rendered by a stamp in SidebarChrome; the skin lives in fork-theme.css.
 */

import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { CircleUserRoundIcon, SettingsIcon } from "lucide-react";

import { forkAccount } from "./fork-config";
import { SharedTooltipTrigger } from "./components/ui/shared-tooltip";
import { useGT } from "gt-react";
import { hasMcpFailuresAtom } from "./state/presentation";

export function ForkSidebarFooterAccount() {
  const gt = useGT();
  const navigate = useNavigate();
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          data-slot="fork-footer-account"
          aria-label={gt`Settings`}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-sidebar-foreground"
          onClick={() => {
            void navigate({ to: "/settings" });
          }}
        >
          <CircleUserRoundIcon className="size-4.5 shrink-0" />
          <span
            className="min-w-0 truncate text-xs font-medium text-foreground/80"
            style={{ userSelect: "none" }}
          >
            {forkAccount.name}
          </span>
          <span className="relative ms-auto flex size-4 shrink-0 items-center justify-center">
            <SettingsIcon className="size-4 text-sidebar-muted-foreground" />
            {hasMcpFailures ? (
              <span
                aria-hidden
                className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-warning ring-2 ring-sidebar"
              />
            ) : null}
          </span>
        </button>
      }
      label={gt`Settings`}
      side="top"
    />
  );
}
