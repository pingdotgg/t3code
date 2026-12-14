/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PackageIcon,
  PanelRightIcon,
} from "lucide-react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { setThreadDetailsExpanded, useThreadDetailsExpanded } from "~/threadDetailsExpandedStore";
import { KINDS } from "../sample";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import {
  dragArtifact,
  openThreadArtifact,
  openThreadArtifacts,
  threadArtifactsPage,
  useOpenPicture,
} from "./openArtifact";
import { isPicture, useThreadArtifacts } from "./threadArtifacts";

const ROWS = 4;
const PICTURES = 8;

/** What the thread made or holds, as a block of T3 Code's details card. */
export function ThreadArtifactsBlock({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const artifacts = useThreadArtifacts(threadRef);
  const folded = useThreadDetailsExpanded(threadRef, "artifactsFolded");
  const openPicture = useOpenPicture(threadRef);
  if (artifacts.length === 0) return null;

  const rows = artifacts.filter((entry) => !isPicture(entry)).slice(0, ROWS);
  const pictures = artifacts.filter(isPicture).slice(0, PICTURES);
  const more = artifacts.length - rows.length - pictures.length;
  const example = artifacts.some((entry) => entry.stored === undefined);
  const Chevron = folded ? ChevronRightIcon : ChevronDownIcon;
  return (
    <ThreadDetailsSection
      data-thread-artifacts-panel
      headingId="thread-details-artifacts-heading"
      title="Artifacts"
      showHeading={false}
    >
      <div>
        <div className="relative">
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            aria-expanded={!folded}
            onClick={() => setThreadDetailsExpanded(threadRef, "artifactsFolded", !folded)}
          >
            <PackageIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span className="truncate">Artifacts</span>
            <Chevron aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
            <span className="min-w-0 flex-1 truncate pe-7 text-right text-xs font-normal text-muted-foreground tabular-nums">
              {folded ? artifacts.length : example ? "Example data" : null}
            </span>
          </ThreadDetailsControl>
          <span className="absolute top-1 right-1 flex">
            <SharedTooltipTrigger
              label="Show beside the thread"
              side="left"
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label="Show artifacts beside the thread"
                  onClick={() => openThreadArtifacts(threadRef)}
                />
              }
            >
              <PanelRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
            </SharedTooltipTrigger>
          </span>
        </div>
        {folded ? null : (
          <>
            {rows.map((artifact) => {
              const { icon: Icon, label } = KINDS[artifact.kind];
              return (
                <ThreadDetailsControl
                  key={artifact.key}
                  variant="ghost"
                  size="sm"
                  {...dragArtifact(artifact)}
                  onClick={() => openThreadArtifact(threadRef, artifact)}
                >
                  <Icon aria-label={label} className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">
                    <ArtifactAge artifact={artifact} />
                  </span>
                  <ChevronRightIcon aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
                </ThreadDetailsControl>
              );
            })}
            {pictures.length > 0 ? (
              <div className="grid grid-cols-4 gap-1.5 px-2.5 py-1.5">
                {pictures.map((artifact) => (
                  <SharedTooltipTrigger
                    key={artifact.key}
                    label={artifact.title}
                    side="left"
                    render={
                      <button
                        type="button"
                        aria-label={artifact.title}
                        {...dragArtifact(artifact)}
                        onClick={() => void openPicture(artifact, artifacts)}
                        className="aspect-[4/3] min-w-0 cursor-pointer overflow-hidden rounded-md border outline-none hover:border-ring focus-visible:border-ring"
                      />
                    }
                  >
                    <ArtifactPicture artifact={artifact} className="size-full" />
                  </SharedTooltipTrigger>
                ))}
              </div>
            ) : null}
            <ThreadDetailsControl
              variant="ghost"
              size="sm"
              tone="muted"
              render={<Link {...threadArtifactsPage(threadRef)} />}
            >
              <ArrowRightIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className="min-w-0 flex-1 truncate">Open in Artifacts</span>
              {more > 0 ? (
                <span className="text-xs font-normal tabular-nums">{more} more</span>
              ) : null}
            </ThreadDetailsControl>
          </>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
