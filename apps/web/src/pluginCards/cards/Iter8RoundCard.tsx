import { T, useGT, useMessages, Var } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import { useEffect, useEffectEvent } from "react";

import { type OpenIter8ReviewResult, useOpenIter8Review } from "~/iter8/openIter8Review";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { PluginCardShell } from "../core/PluginCardShell";
import type { PluginCardRendererProps } from "../core/types";
import {
  claimPageAutoOpen,
  isOpenablePage,
  isPageOpenedCard,
  noteMeta,
  pageLabel,
  pageUrl,
} from "./iter8GittyCards.logic";
import { PluginCardActionButton } from "./shared/PluginCardActionButton";

export function Iter8RoundCard({
  card,
  createdAt,
  threadRef,
}: PluginCardRendererProps<"iter8.round">) {
  const gt = useGT();
  const messages = useMessages();
  const data = card.data;
  const openReview = useOpenIter8Review(threadRef);
  const pageOpened = isPageOpenedCard(card);

  const reportUnopened = (result: OpenIter8ReviewResult) => {
    if (result.kind === "opened") return;
    toastManager.add({
      type: "error",
      title: gt("Could not open the page"),
      description:
        result.kind === "failed"
          ? result.message
          : result.reason === "no-preview"
            ? gt("No preview is available in this thread.")
            : gt("This is not an iter8 page address."),
    });
  };

  const openPage = () => {
    void openReview(pageUrl(data.page, data.pagePath)).then(reportUnopened, (error: unknown) => {
      reportUnopened({
        kind: "failed",
        message: error instanceof Error ? error.message : gt("The page could not be opened."),
      });
    });
  };

  // An unavailable preview stays quiet here: nobody asked for the page, and the button explains itself.
  const openOnArrival = useEffectEvent(() => {
    if (!claimPageAutoOpen(card, createdAt, Date.now())) return;
    void openReview(pageUrl(data.page, data.pagePath)).then((result) => {
      if (result.kind === "failed") reportUnopened(result);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- docks the review in the side panel, outside React, when a freshly published page's card mounts
  useEffect(() => {
    openOnArrival();
  }, []);

  return (
    <div className="@container/iter8-round">
      <PluginCardShell
        label={gt("Review round")}
        title={
          <span className="inline-flex min-w-0 items-center gap-x-3">
            {pageOpened ? (
              <span className="min-w-0 truncate">
                {gt("Review of {page}", { page: pageLabel(data.page, data.pagePath) })}
              </span>
            ) : null}
            <span className="shrink-0">{gt("Round {round}", { round: data.round })}</span>
            <span className="shrink-0 font-normal text-muted-foreground">
              {data.notes.length === 0
                ? gt("No notes yet")
                : gt("{count, plural, one {{count} note} other {{count} notes}}", {
                    count: data.notes.length,
                  })}
            </span>
            {isOpenablePage(data.page) && !pageOpened ? (
              <span className="min-w-0 truncate font-normal text-muted-foreground">
                <T>
                  on <Var>{pageLabel(data.page, data.pagePath)}</Var>
                </T>
              </span>
            ) : null}
          </span>
        }
        actions={
          isOpenablePage(data.page) ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt("Open page beside chat")}
                    onClick={openPage}
                  />
                }
              >
                <PanelRightIcon className="size-3" />
                <span className="hidden @[28rem]/iter8-round:inline">
                  {gt("Open page beside chat")}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">{gt("Open page beside chat")}</TooltipPopup>
            </Tooltip>
          ) : null
        }
      >
        {data.notes.length === 0 ? null : (
          <ul className="px-3 pb-1">
            {data.notes.map((note) => {
              const open = note.state === "open";
              return (
                <li
                  key={note.id}
                  className="border-t border-border/60 py-2.5 first:border-t-0 first:pt-0.5"
                >
                  <p
                    className={cn(
                      "text-sm wrap-anywhere",
                      open ? "text-foreground/85" : "text-muted-foreground",
                    )}
                  >
                    {note.text}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span className="text-secondary-label">
                      {noteMeta(note, messages).join(" · ")}
                    </span>
                    {open ? (
                      <>
                        <PluginCardActionButton
                          card={card}
                          actionId={`reply:${note.id}`}
                          threadRef={threadRef}
                        />
                        <PluginCardActionButton
                          card={card}
                          actionId={`resolve:${note.id}`}
                          threadRef={threadRef}
                        />
                      </>
                    ) : (
                      <span className="text-muted-foreground">
                        {gt("Resolved", { $context: "a review note's state" })}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </PluginCardShell>
    </div>
  );
}
