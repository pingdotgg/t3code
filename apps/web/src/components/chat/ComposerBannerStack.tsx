import { useGT } from "gt-react";
import { InfoIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerBanner, type ComposerBannerVariant } from "./ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";
import { isEditableFocused } from "~/lib/editableFocus";
import { observeResize } from "~/lib/observeResize";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { isPreviewFocused } from "~/lib/previewFocus";
import { getTerminalFocusOwner } from "~/lib/terminalFocus";
import { backgroundVoiceInput, hasPresentedActiveVoiceInput } from "~/speech/voiceInputSession";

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
  readonly children?: ReactNode;
  readonly actions?: ReactNode;
  readonly dismissLabel?: string;
  readonly onDismiss?: () => void;
  /** For a card the user opened: Escape dismisses it before reaching window shortcuts such as Stop. */
  readonly closesOnEscape?: boolean;
}

const GROUPS = ["environment", "attention"] as const;

const FADE_IN =
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

/**
 * Notices about sending from this composer, each its own attached card. Consecutive cards join
 * edge to edge, and the last joins the composer or the drawer below it. Detached cards stand
 * apart instead, for layouts where the composer must not move when a notice appears.
 */
export function ComposerBannerStack({
  items,
  detached = false,
}: {
  readonly items: ReadonlyArray<ComposerBannerStackItem>;
  readonly detached?: boolean;
}) {
  const ordered = GROUPS.flatMap((group) =>
    items.filter((item) => (item.group ?? "attention") === group),
  );
  if (detached) {
    return ordered.map((item) => (
      <div key={item.id} data-composer-banner-stack="true" className={FADE_IN}>
        <NoticeCard item={item} detached />
      </div>
    ));
  }
  return ordered.map((item) => (
    <ComposerBanner.Attachment key={item.id} data-composer-banner-stack="true" className={FADE_IN}>
      <NoticeCard item={item} />
    </ComposerBanner.Attachment>
  ));
}

const SUBPIXEL_ROUNDING = 0.001;

function NoticeText({
  children,
  className,
  detailsLabel,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly detailsLabel: string;
}) {
  const gt = useGT();
  const textRef = useRef<HTMLSpanElement>(null);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const [detailsAtWidth, setDetailsAtWidth] = useState<number | null>(null);
  const showDetails = detailsAtWidth !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures text overflow in the DOM via ResizeObserver and MutationObserver to show the details button
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const banner = text.closest("[data-slot=composer-banner]");
    const range = document.createRange();
    const measure = () => {
      // Ignore the space taken by the details button itself so it cannot
      // sustain its own overflow after the text would otherwise fit.
      const recoveredWidth = detailsRef.current ? detailsRef.current.offsetWidth + 4 : 0;
      const hidden =
        getComputedStyle(text).position === "absolute" && Boolean(text.textContent?.trim());
      const overflowing =
        hidden ||
        [text, ...text.querySelectorAll("*")].some((element) => {
          // A range spans laid-out content only; scrollWidth also counts positioned layers
          // such as a link's touch hit area, which overflow without cutting any text.
          // The two rects can disagree by float rounding (~0.00001px on phones); real
          // overflow is at least one layout unit, 1/64 of a device pixel.
          range.selectNodeContents(element);
          return (
            range.getBoundingClientRect().width >
            element.getBoundingClientRect().width + recoveredWidth + SUBPIXEL_ROUNDING
          );
        });
      // The button's width can wrap the banner's actions onto a second row, which gives
      // the text room and removes the button, which unwraps the row again. Once shown,
      // the button stays until the banner itself gets wider than where it appeared.
      const width = banner?.clientWidth ?? text.clientWidth;
      setDetailsAtWidth((shownAt) =>
        overflowing
          ? (shownAt ?? width)
          : banner && shownAt !== null && width <= shownAt
            ? shownAt
            : null,
      );
    };
    measure();
    const stopObserving = observeResize([text, banner ?? text], measure);
    let content = text.textContent;
    const mutations = new MutationObserver(() => {
      if (text.textContent !== content) {
        content = text.textContent;
        setDetailsAtWidth(null);
      }
      measure();
    });
    mutations.observe(text, { childList: true, subtree: true, characterData: true });
    return () => {
      stopObserving();
      mutations.disconnect();
    };
  }, []);

  return (
    <span className="contents">
      <span ref={textRef} className={className}>
        {children}
      </span>
      {showDetails ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <Button
                ref={detailsRef}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={detailsLabel}
                className="flex-none self-center"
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
            <ComposerBanner.Scroll>{children}</ComposerBanner.Scroll>
          </PopoverPopup>
        </Popover>
      ) : null}
    </span>
  );
}

/**
 * Whether a visible card that closes on Escape takes this key. It listens on its document while
 * bubbling, so the composer's own Escape (menus, suggestions, held sends) runs first and window
 * shortcuts such as Stop run after. It yields to open layers, find bars, terminals, previews,
 * dictation and other text fields, and only takes Escape from its own chat pane.
 */
function bannerTakesEscape(banner: HTMLElement, event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  // A maximized right panel leaves the chat column mounted but inert.
  if (banner.closest("[inert]") || banner.getClientRects().length === 0) return false;
  const doc = banner.ownerDocument;
  // A layer hosting the card, such as the narrow right panel sheet, does not outrank it.
  for (const layer of doc.querySelectorAll(ESCAPE_LAYER_SELECTOR)) {
    if (!layer.contains(banner)) return false;
  }
  if (getTerminalFocusOwner(doc) !== null || isPreviewFocused(doc)) return false;
  if (hasPresentedActiveVoiceInput() || backgroundVoiceInput() !== null) return false;
  const target = event.target;
  if (!isElementOfAnyWindow(target)) return false;
  const pane = banner.closest("[data-side-chat-pane]");
  // Escape from the page body belongs to the main chat, whose Stop also takes it.
  const targetPane = target === doc.body ? null : target.closest("[data-side-chat-pane]");
  if (targetPane !== pane) return false;
  for (const bar of doc.querySelectorAll("[data-thread-find-bar]")) {
    if (bar.closest("[data-side-chat-pane]") === pane) return false;
  }
  return !isEditableFocused(target) || target.closest('[data-testid="composer-editor"]') !== null;
}

/** The composer of the chat pane that hosts this card, to keep keyboard focus when it closes. */
function composerOf(banner: HTMLElement): HTMLElement | null {
  const pane = banner.closest("[data-side-chat-pane]");
  for (const editor of banner.ownerDocument.querySelectorAll<HTMLElement>(
    '[data-testid="composer-editor"]',
  )) {
    if (editor.closest("[data-side-chat-pane]") === pane) return editor;
  }
  return null;
}

function NoticeCard({
  item,
  detached = false,
}: {
  readonly item: ComposerBannerStackItem;
  readonly detached?: boolean;
}) {
  const gt = useGT();
  const rootRef = useRef<HTMLDivElement>(null);
  const closesOnEscape = item.closesOnEscape === true && item.onDismiss !== undefined;
  const dismissOnEscape = useEffectEvent((event: KeyboardEvent) => {
    const root = rootRef.current;
    if (!root || !item.onDismiss || !bannerTakesEscape(root, event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (root.contains(root.ownerDocument.activeElement)) composerOf(root)?.focus();
    item.onDismiss();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for Escape on the card's own document, which may be a pop-out window
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument;
    if (!closesOnEscape || !doc) return;
    const onKeyDown = (event: KeyboardEvent) => dismissOnEscape(event);
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [closesOnEscape]);
  return (
    <ComposerBanner.Root
      ref={rootRef}
      role={item.variant === "error" || item.variant === "warning" ? "alert" : undefined}
      variant={item.variant}
      detached={detached}
      density="comfortable"
      data-chat-composer-collapsed-controls="true"
    >
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
          {item.icon}
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="items-baseline whitespace-nowrap">
          <NoticeText
            detailsLabel={
              typeof item.title === "string"
                ? gt`Show full title: ${{ title: item.title }}`
                : gt`Show title details`
            }
            className="min-w-0 truncate font-medium leading-7 sm:leading-6"
          >
            {item.title}
          </NoticeText>
          {item.description ? (
            <NoticeText
              detailsLabel={
                typeof item.title === "string"
                  ? gt`Show details: ${{ title: item.title }}`
                  : gt`Show notice details`
              }
              className="w-0 min-w-0 grow truncate text-muted-foreground @max-[400px]:sr-only"
            >
              {item.description}
            </NoticeText>
          ) : null}
        </ComposerBanner.Content>
        {item.actions || item.onDismiss ? (
          <ComposerBanner.Actions className="min-w-14 sm:min-w-12">
            {item.actions}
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
