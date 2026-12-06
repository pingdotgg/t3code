import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DispatchPair, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { EllipsisIcon } from "lucide-react";

import { buildThreadRouteParams } from "~/threadRoutes";

import { Button } from "../../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { useAfterItStopsText } from "./pairCopy";
import { pairActions } from "./pairView.logic";
import { usePairActionLabel, usePairActions } from "./usePairActions";

/** The menu button of a pair's card, for moving focus there when the control it came from is gone. */
export function pairMenuTrigger(slug: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-pair-menu="${CSS.escape(slug)}"]`);
}

/** The pair's controls in the one order every surface uses, then a way to talk to the supervisor. */
export function PairMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly pair: DispatchPair;
}) {
  const { environmentId, pair } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const label = usePairActionLabel();
  const afterItStops = useAfterItStopsText();
  const { run, busy, allowed } = usePairActions(environmentId, pair);
  const items = pairActions(pair);
  const supervisorThreadId =
    pair.seats.find((seat) => seat.role === "supervisor")?.threadId ?? null;

  return (
    // Revealed on hover or focus where a pointer can hover; touch has no hover, so it stays shown.
    <span className="flex opacity-0 group-hover/pair-card:opacity-100 focus-within:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              data-pair-menu={pair.initiative}
              aria-label={gt("{slug} pair actions", { slug: pair.initiative })}
            />
          }
        >
          <EllipsisIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          {items.map((item) => (
            <MenuItem
              key={item.id}
              disabled={item.disabledReason !== null || !allowed(item.id) || busy !== null}
              onClick={() => void run(item.id)}
            >
              {label(item.id)}
              {item.disabledReason === "after-it-stops" ? (
                <MenuItemDetail>{afterItStops()}</MenuItemDetail>
              ) : null}
            </MenuItem>
          ))}
          {items.length > 0 ? <MenuSeparator /> : null}
          <MenuItem
            disabled={supervisorThreadId === null}
            onClick={() => {
              if (supervisorThreadId === null) return;
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, supervisorThreadId)),
              });
            }}
          >
            {gt("Message supervisor")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </span>
  );
}
