import { Dialog } from "@base-ui/react/dialog";
import { T, useGT } from "gt-react";
import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { LedQuotaMeter } from "~/components/usage/LedQuotaMeter";
import { tvFontSize, useTvPreferences } from "./tvPreferences";
import { cn } from "~/lib/utils";
import { dismissTvOverlayOnClick, useTvBackHandler } from "./tvOverlayBack";

export const TV_GLASS =
  "rounded-2xl border border-(--silk-glass-border) bg-(image:--silk-settings-card-bg) shadow-(--silk-settings-card-shadow)";
export const TV_MUTED = "text-tv-muted";
const TV_OVERLAY = "tv-overlay dark";
export const TV_ACTION =
  "inline-flex min-h-12 max-w-full min-w-12 touch-manipulation cursor-pointer items-center justify-center gap-2 rounded-xl wrap-anywhere border border-(--silk-glass-border) bg-(--silk-surface-well) px-3.5 py-1.5 text-center font-semibold text-tv-ink hover:bg-(--silk-surface-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--silk-violet) disabled:cursor-default disabled:opacity-45 aria-pressed:border-(--silk-selection-edge-strong) aria-pressed:bg-(--silk-surface-selected)";
export const TV_FIELD =
  "min-h-12 min-w-0 rounded-xl border border-(--silk-glass-border) bg-(--silk-surface-deep) px-3 py-2 text-tv-ink placeholder:text-tv-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--silk-violet)";

export function TvButton({
  className,
  silk,
  compact,
  ...props
}: ComponentProps<"button"> & { silk?: boolean; compact?: boolean }) {
  return (
    <button
      {...props}
      type={props.type ?? "button"}
      className={cn(
        TV_ACTION,
        compact && "min-h-9 min-w-9 gap-1.5 px-2.5 text-tv-small",
        silk && "bg-(image:--silk-cta-bg) text-(--silk-cta-foreground) shadow-(--silk-cta-shadow)",
        className,
      )}
    />
  );
}

export function TvModal({
  title,
  open,
  onOpenChange,
  wide,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  wide?: boolean;
  children: ReactNode;
}) {
  const [{ tvScale, nightDimming }] = useTvPreferences();
  const dismiss = () => onOpenChange(false);
  useTvBackHandler(open, dismiss);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange} disablePointerDismissal>
      <Dialog.Portal>
        <Dialog.Backdrop
          data-tv-modal-backdrop
          className="fixed inset-0 z-50 bg-tv-backdrop backdrop-blur-sm [-webkit-app-region:no-drag]"
          onClick={(event) => dismissTvOverlayOnClick(event, dismiss)}
        />
        <Dialog.Popup
          className={cn(
            TV_GLASS,
            TV_OVERLAY,
            "fixed top-1/2 left-1/2 z-50 flex max-h-[92dvh] w-[min(92vw,44rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden bg-(--silk-surface-glass) text-tv-base shadow-(--silk-floating-shadow) outline-none",
            wide && "w-[min(94vw,88rem)]",
          )}
          style={
            {
              "--tv-font": tvFontSize(tvScale),
              filter: nightDimming > 0 ? `brightness(${1 - nightDimming / 100})` : undefined,
            } as CSSProperties
          }
        >
          <header className="flex shrink-0 items-center justify-between gap-4 border-b border-(--silk-soft-edge) px-5 py-3">
            <Dialog.Title className="text-tv-title font-semibold text-tv-ink">{title}</Dialog.Title>
            <TvButton compact onClick={(event) => dismissTvOverlayOnClick(event, dismiss)}>
              <T>Close</T>
            </TvButton>
          </header>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function TvDetail({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-b border-(--silk-soft-edge) py-3 first:pt-0">
      <h3 className="text-tv-small font-semibold text-(--silk-violet)">{title}</h3>
      {children}
    </section>
  );
}

export function TvQuotaMeter({
  remaining,
  label,
  pace = null,
}: {
  remaining: number;
  label: string;
  pace?: number | null;
}) {
  const gt = useGT();
  return (
    <LedQuotaMeter
      size="tv"
      remainingPercent={remaining}
      paceRemainingPercent={pace}
      ariaLabel={label}
      ariaDescription={
        pace === null ? undefined : gt("{timeLeft}% of the window left", { timeLeft: pace })
      }
    />
  );
}
