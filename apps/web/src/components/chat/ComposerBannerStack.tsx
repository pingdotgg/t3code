import { useGT } from "gt-react";
import { InfoIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  ComposerBanner,
  composerBannerDetailClassName,
  composerBannerTitleClassName,
  type ComposerBannerVariant,
} from "./ComposerBanner";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

/**
 * Where a notice sits in the stack. The machine comes first, then what needs you; the
 * order is fixed so rows never trade places as notices come and go.
 */
export type ComposerBannerGroup = "environment" | "attention";

export interface ComposerBannerStackItem {
  readonly id: string;
  readonly variant: ComposerBannerVariant;
  readonly group?: ComposerBannerGroup;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly descriptionDetails?: ReactNode;
  readonly children?: ReactNode;
  readonly actions?: ReactNode;
  readonly dismissLabel?: string;
  readonly onDismiss?: () => void;
}

const GROUPS = ["environment", "attention"] as const;

const FADE_IN =
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

/** Notices about sending from this composer, with machine notices before attention notices. */
export function ComposerBannerStack({
  items,
  detached = false,
}: {
  readonly items: ReadonlyArray<ComposerBannerStackItem>;
  readonly detached?: boolean;
}) {
  const ordered = GROUPS.flatMap((group) =>
    items
      .filter((item) => (item.group ?? "attention") === group)
      .sort(
        (a, b) =>
          (a.variant === "error" ? 0 : a.variant === "warning" ? 1 : 2) -
          (b.variant === "error" ? 0 : b.variant === "warning" ? 1 : 2),
      ),
  );
  if (detached) {
    return ordered.map((item) => (
      <div key={item.id} data-composer-banner-stack="true" className={FADE_IN}>
        <NoticeCard item={item} detached />
      </div>
    ));
  }
  const [first, ...rest] = ordered;
  const overflowLabel = `${rest.length} other ${rest.length === 1 ? "notice" : "notices"}`;
  if (!first) return null;
  return (
    <ComposerBanner.Attachment key={first.id} data-composer-banner-stack="true" className={FADE_IN}>
      <NoticeCard
        item={first}
        overflow={
          rest.length ? (
            <Popover>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <PopoverTrigger
                      render={<Button variant="ghost-muted" size="xs" aria-label={overflowLabel} />}
                    />
                  }
                >
                  +{rest.length}
                </TooltipTrigger>
                <TooltipPopup>{overflowLabel}</TooltipPopup>
              </Tooltip>
              <PopoverPopup side="top" align="end" className="w-[min(40rem,calc(100vw-2rem))]">
                <ComposerBanner.Scroll>
                  {rest.map((item) => (
                    <NoticeCard key={item.id} item={item} detached />
                  ))}
                </ComposerBanner.Scroll>
              </PopoverPopup>
            </Popover>
          ) : null
        }
      />
    </ComposerBanner.Attachment>
  );
}

const SUBPIXEL_ROUNDING = 0.001;

function textElementOverflows(
  element: HTMLSpanElement,
  range: Range,
  recoveredWidth: number,
): boolean {
  if (getComputedStyle(element).position === "absolute" && Boolean(element.textContent?.trim()))
    return true;
  const descendants = Array.from(element.querySelectorAll("*"));
  // An open popover inside a title mounts a position:fixed focus guard that stretches ancestor ranges to the viewport origin.
  const fixedGuards = descendants.filter((node) => getComputedStyle(node).position === "fixed");
  return [element, ...descendants].some((node) => {
    if (fixedGuards.some((guard) => guard === node || node.contains(guard))) return false;
    // A range spans laid-out content only; scrollWidth also counts positioned layers
    // such as a link's touch hit area, which overflow without cutting any text.
    // The two rects can disagree by float rounding (~0.00001px on phones); real
    // overflow is at least one layout unit, 1/64 of a device pixel.
    range.selectNodeContents(node);
    return (
      range.getBoundingClientRect().width >
      node.getBoundingClientRect().width + recoveredWidth + SUBPIXEL_ROUNDING
    );
  });
}

function NoticeContent({ item }: { readonly item: ComposerBannerStackItem }) {
  const gt = useGT();
  const titleRef = useRef<HTMLSpanElement>(null);
  const descriptionRef = useRef<HTMLSpanElement>(null);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const [detailsAtWidth, setDetailsAtWidth] = useState<number | null>(null);
  const showDetails = detailsAtWidth !== null;
  const hasDescription = Boolean(item.description);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures text overflow in the DOM via ResizeObserver and MutationObserver to show a single details button
  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!title) return;
    const description = hasDescription ? descriptionRef.current : null;
    const measured = description ? [title, description] : [title];
    const banner = title.closest("[data-slot=composer-banner]");
    const range = document.createRange();
    const measure = () => {
      // Ignore the space taken by the details button itself so it cannot
      // sustain its own overflow after the text would otherwise fit.
      const recoveredWidth = detailsRef.current ? detailsRef.current.offsetWidth + 6 : 0;
      const overflowing = measured.some((element) =>
        textElementOverflows(element, range, recoveredWidth),
      );
      // The button's width can wrap the banner's actions onto a second row, which gives
      // the text room and removes the button, which unwraps the row again. Once shown,
      // the button stays until the banner itself gets wider than where it appeared.
      const width = banner?.clientWidth ?? title.clientWidth;
      setDetailsAtWidth((shownAt) =>
        overflowing
          ? (shownAt ?? width)
          : banner && shownAt !== null && width <= shownAt
            ? shownAt
            : null,
      );
    };
    measure();
    const stopObserving = observeResize(banner ? [...measured, banner] : measured, measure);
    let content = measured.map((element) => element.textContent).join("\0");
    const mutations = new MutationObserver(() => {
      const nextContent = measured.map((element) => element.textContent).join("\0");
      if (nextContent !== content) {
        content = nextContent;
        setDetailsAtWidth(null);
      }
      measure();
    });
    for (const element of measured) {
      mutations.observe(element, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      stopObserving();
      mutations.disconnect();
    };
  }, [hasDescription]);

  const detailsLabel =
    typeof item.title === "string"
      ? gt`Show details: ${{ title: item.title }}`
      : gt`Show notice details`;
  const detailsBody = item.descriptionDetails ?? item.description;

  return (
    <ComposerBanner.Content className="whitespace-nowrap">
      <span ref={titleRef} className={composerBannerTitleClassName}>
        {item.title}
      </span>
      {item.description ? (
        <span
          ref={descriptionRef}
          className={cn(composerBannerDetailClassName, "@max-[400px]:sr-only")}
        >
          {item.description}
        </span>
      ) : null}
      {showDetails || item.descriptionDetails !== undefined ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <Button
                ref={detailsRef}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={detailsLabel}
                className="me-0.5 flex-none self-center"
              />
            }
          >
            <InfoIcon />
          </PopoverTrigger>
          <PopoverPopup
            aria-label={gt`Notice details`}
            tooltipStyle
            side="top"
            className="max-w-[min(30rem,calc(100vw-2rem))] whitespace-normal wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal] [&_[data-slot=inline-button]]:max-w-full"
          >
            <ComposerBanner.Scroll>
              {detailsBody ? (
                <div className="space-y-1">
                  <div className="text-label text-foreground">{item.title}</div>
                  <div
                    className={
                      item.variant === "error" || item.variant === "warning"
                        ? "text-foreground"
                        : "text-muted-foreground"
                    }
                  >
                    {detailsBody}
                  </div>
                </div>
              ) : (
                item.title
              )}
            </ComposerBanner.Scroll>
          </PopoverPopup>
        </Popover>
      ) : null}
    </ComposerBanner.Content>
  );
}

function NoticeCard({
  item,
  detached = false,
  overflow,
}: {
  readonly overflow?: ReactNode;
  readonly item: ComposerBannerStackItem;
  readonly detached?: boolean;
}) {
  const gt = useGT();
  return (
    <ComposerBanner.Root
      role={item.variant === "error" || item.variant === "warning" ? "alert" : undefined}
      variant={item.variant}
      detached={detached}
      data-chat-composer-collapsed-controls="true"
    >
      <ComposerBanner.Row>
        <ComposerBanner.Icon>{item.icon}</ComposerBanner.Icon>
        <NoticeContent item={item} />
        {item.actions || item.onDismiss || overflow ? (
          <ComposerBanner.Actions>
            {overflow}
            {item.actions ? (
              <span className="flex min-w-0 shrink items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {item.actions}
              </span>
            ) : null}
            {item.onDismiss ? (
              <ComposerBanner.Dismiss
                aria-label={item.dismissLabel ?? gt`Dismiss warning`}
                onClick={item.onDismiss}
              />
            ) : null}
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
      {item.children ? <ComposerBanner.Children>{item.children}</ComposerBanner.Children> : null}
    </ComposerBanner.Root>
  );
}
