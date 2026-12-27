import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import {
  getDesktopUpdateCardTitle,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
} from "../desktopUpdate.logic";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { type BetterT3UpdateDetails, useBetterT3Update } from "../../state/betterT3Update";
import { BetterT3Mark } from "../BetterT3Mark";
import { openDesktopUpdateReleaseNotes } from "../desktopUpdate.toast";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

function keyReleaseNoteItems(items: ReadonlyArray<string>) {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const occurrence = occurrences.get(item) ?? 0;
    occurrences.set(item, occurrence + 1);
    return { item, key: JSON.stringify([item, occurrence]) };
  });
}

/** Feed times read "3h ago"; build days from a prerelease version read "today" or "2d ago". */
function formatReleaseAge(releasedAt: string, resolve: MessageResolver): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(releasedAt);
  if (!day) return formatRelativeTimeLabel(releasedAt, resolve);
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round(
    (today - Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) / 86_400_000,
  );
  return days <= 0 ? resolve(msg("today")) : resolve(msg`${{ days }}d ago`);
}

function ReleaseLink({
  children,
  releaseUrl,
  shell,
}: {
  readonly children: string;
  readonly releaseUrl: string;
  readonly shell: DesktopUpdateShell | undefined;
}) {
  return (
    <a
      className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      href={releaseUrl}
      onClick={(event) => {
        event.preventDefault();
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
    >
      {children}
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" strokeWidth={2} />
    </a>
  );
}

function ReleaseNoteItems({ items }: { readonly items: ReadonlyArray<string> }) {
  return (
    <ul className="space-y-1.5 pl-4 text-xs leading-5 text-popover-foreground/90">
      {keyReleaseNoteItems(items).map(({ item, key }) => {
        const highlight = /^\*\*([^*]+)\*\* (.+)$/.exec(item);
        return (
          <li className="list-disc break-words" key={key}>
            {highlight ? (
              <>
                <strong>{highlight[1]}</strong> {highlight[2]}
              </>
            ) : (
              item
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** What a Better T3 update brings, under the app's icon. */
export function BetterT3ReleaseNotes({
  className,
  description,
  details,
  shell,
  title,
}: {
  readonly className?: string;
  readonly description: string;
  readonly details: BetterT3UpdateDetails | null;
  readonly shell: DesktopUpdateShell | undefined;
  readonly title: string;
}) {
  const gt = useGT();
  return (
    <section aria-label={title} className={cn("text-left text-pretty", className)}>
      <div className="group/mark flex items-center gap-2.5">
        <BetterT3Mark aria-hidden className="size-8 shrink-0" />
        <div className="min-w-0">
          <div className="text-sm leading-5 font-medium">{title}</div>
          <div className="text-xs leading-4 text-muted-foreground">{description}</div>
        </div>
      </div>
      {details && details.changes.length > 0 ? (
        <>
          <h3 className="mt-3 mb-2 text-foreground text-xs leading-4 font-semibold">
            <T>What's changed</T>
          </h3>
          <ReleaseNoteItems items={details.changes} />
        </>
      ) : null}
      {details?.url ? (
        <ReleaseLink releaseUrl={details.url} shell={shell}>
          {gt`View changes on GitHub`}
        </ReleaseLink>
      ) : null}
    </section>
  );
}

export function SidebarUpdateReleaseNotes({
  embedded = false,
  shell,
  state,
}: {
  /** Inside a dialog that already scrolls and sets the width. */
  readonly embedded?: boolean;
  readonly shell: DesktopUpdateShell | undefined;
  readonly state: DesktopUpdateState;
}) {
  const gt = useGT();
  const m = useMessages();
  const version = getDesktopUpdateDownloadedVersion(state);
  const betterT3 = useBetterT3Update(version)?.next;
  const releasedAt = state.releaseNotes.find(
    (releaseNote) => releaseNote.version === version,
  )?.releasedAt;

  return (
    <div
      className={cn(
        "flex min-h-0 flex-col text-left text-pretty",
        !embedded &&
          "max-h-[calc(var(--available-height)-0.5rem)] w-fit max-w-[min(24rem,calc(100vw-2rem))]",
      )}
    >
      <div className={cn("shrink-0", !embedded && "px-1")}>
        <div className="text-sm leading-5 font-medium">{getDesktopUpdateCardTitle(state, m)}</div>
        {version ? (
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
            {releasedAt ? `${version}, ${formatReleaseAge(releasedAt, m)}` : version}
          </div>
        ) : null}
      </div>
      <div
        className={cn(
          "pt-3 pb-1",
          !embedded && "min-h-0 max-h-[min(28rem,calc(100vh-6rem))] overflow-y-auto px-1",
        )}
      >
        {state.releaseNotes.map((releaseNote, index) => {
          const releaseUrl = getDesktopUpdateReleaseUrl(releaseNote.version);
          const omittedItemCount = Math.max(0, releaseNote.totalItems - releaseNote.items.length);
          const linkLabel =
            releaseNote.stats ??
            (omittedItemCount === 0
              ? gt`View release on GitHub`
              : gt`${plural(
                  { count: omittedItemCount },
                  {
                    one: part`${{ count: omittedItemCount }} more change on GitHub`,
                    other: part`${{ count: omittedItemCount }} more changes on GitHub`,
                  },
                )}`);

          const generated = releaseNote.stats !== undefined || releaseNote.intro !== undefined;
          return (
            <section className={index > 0 ? "mt-4" : undefined} key={releaseNote.version}>
              {generated ? (
                releaseNote.version !== version && (
                  <h3 className="mb-1 text-xs leading-4 font-medium text-muted-foreground">
                    {releaseNote.releasedAt
                      ? `${releaseNote.version}, ${formatReleaseAge(releaseNote.releasedAt, m)}`
                      : releaseNote.version}
                  </h3>
                )
              ) : (
                <h3 className="mb-2 text-foreground text-xs leading-4 font-semibold">
                  {index === 0 ? (
                    <T>What's changed</T>
                  ) : (
                    <T>
                      Changes in <Var>{releaseNote.version}</Var>
                    </T>
                  )}
                </h3>
              )}
              {releaseNote.intro ? (
                <p className="break-words text-xs leading-5 text-popover-foreground">
                  {releaseNote.intro}
                </p>
              ) : releaseNote.items.length > 0 ? (
                <ReleaseNoteItems items={releaseNote.items} />
              ) : null}
              {releaseNote.footer && (
                <p className="mt-2 text-xs leading-5 font-semibold">{releaseNote.footer}</p>
              )}
              {releaseUrl && (
                <ReleaseLink releaseUrl={releaseUrl} shell={shell}>
                  {linkLabel}
                </ReleaseLink>
              )}
            </section>
          );
        })}
        {state.omittedReleaseCount > 0 ? (
          <div className="mt-3">
            <ReleaseLink releaseUrl={getDesktopUpdateReleaseHistoryUrl()} shell={shell}>
              {gt`${plural(
                { count: state.omittedReleaseCount },
                {
                  one: part`${{ count: state.omittedReleaseCount }} older release on GitHub`,
                  other: part`${{ count: state.omittedReleaseCount }} older releases on GitHub`,
                },
              )}`}
            </ReleaseLink>
          </div>
        ) : null}
        {betterT3 ? (
          <BetterT3ReleaseNotes
            className="mt-3 border-t pt-3"
            description={
              betterT3.downloaded
                ? gt`Ready to install`
                : betterT3.local
                  ? gt`Preparing local build`
                  : betterT3.downloaded === false
                    ? gt`Downloading Better T3`
                    : betterT3.details
                      ? gt`Updates together with T3 Code`
                      : gt`Update coming soon. You keep your current one until then.`
            }
            details={betterT3.details}
            shell={shell}
            title={gt`Better T3`}
          />
        ) : null}
      </div>
    </div>
  );
}
