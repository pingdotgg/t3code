import {
  createToaster,
  Toast as ToastPrimitive,
  ToastDescription as ToastDescriptionPrimitive,
  ToastRegion as ToastRegionPrimitive,
  ToastTitle as ToastTitlePrimitive,
  type ToastData,
  type ToastItem,
  type ToastOptions,
  type ToastType,
} from "@ui-sdk/react/toast";
import { type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CopyIcon,
  InfoIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { Button, buttonVariants } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { cn } from "~/lib/utils";

import { SharedTooltipTrigger } from "./shared-tooltip";
import {
  buildVisibleToastLayout,
  hasVisibleToastAction,
  shouldHideCollapsedToastContent,
  shouldRenderThreadScopedToast,
} from "./toast.logic";

export type ThreadToastData = {
  threadRef?: ScopedThreadRef | null;
  threadId?: ThreadId | null;
  leadingIcon?: ReactNode;
  tooltipStyle?: boolean;
  onClose?: (() => void) | undefined;
  dismissAfterVisibleMs?: number;
  hideCopyButton?: boolean;
  additionalActions?: ReadonlyArray<{
    id: string;
    props: ComponentPropsWithoutRef<"button">;
  }>;
  secondaryActionProps?: ComponentPropsWithoutRef<"button">;
  secondaryActionVariant?:
    | "default"
    | "destructive"
    | "destructive-outline"
    | "ghost"
    | "link"
    | "outline"
    | "secondary";
  expandableContent?: ReactNode;
  expandableLabels?: { expand?: string; collapse?: string };
  expandableDescriptionTrigger?: boolean;
  actionLayout?: "inline" | "stacked-end";
  actionVariant?:
    | "default"
    | "destructive"
    | "destructive-outline"
    | "ghost"
    | "link"
    | "outline"
    | "secondary";
};

export interface ToastPositionerOptions {
  anchor?: Element | null | undefined;
  side?: "top" | "bottom" | "left" | "right" | undefined;
  align?: "start" | "center" | "end" | undefined;
  sideOffset?: number | undefined;
  alignOffset?: number | undefined;
}

export interface ToastManagerAddOptions<TData = ThreadToastData> {
  id?: string | undefined;
  type?: ToastType | string | undefined;
  title?: ReactNode;
  description?: ReactNode;
  timeout?: number | undefined;
  priority?: "low" | "high" | undefined;
  actionProps?: ComponentPropsWithoutRef<"button"> | undefined;
  positionerProps?: ToastPositionerOptions | undefined;
  data?: TData | undefined;
  onClose?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
}

export type ToastManagerUpdateOptions<TData = ThreadToastData> = Partial<
  ToastManagerAddOptions<TData>
>;

interface InternalToastMeta {
  userData?: ThreadToastData | undefined;
  actionProps?: ComponentPropsWithoutRef<"button"> | undefined;
  positionerProps?: ToastPositionerOptions | undefined;
}

function toCoreToastType(type: string | undefined): ToastType | undefined {
  if (
    type === "default" ||
    type === "success" ||
    type === "error" ||
    type === "info" ||
    type === "warning" ||
    type === "loading"
  ) {
    return type;
  }
  return undefined;
}

function toCoreToastOptions(
  options: ToastManagerAddOptions<ThreadToastData>,
  previousMeta?: InternalToastMeta,
): ToastOptions<ReactNode> {
  const nextMeta: InternalToastMeta = {
    userData: options.data !== undefined ? options.data : previousMeta?.userData,
    actionProps: "actionProps" in options ? options.actionProps : previousMeta?.actionProps,
    positionerProps:
      options.positionerProps !== undefined
        ? options.positionerProps
        : previousMeta?.positionerProps,
  };

  const result: ToastOptions<ReactNode> = {
    data: nextMeta,
  };
  if (options.id !== undefined) result.id = options.id;
  const resolvedType = toCoreToastType(options.type);
  if (resolvedType !== undefined) result.type = resolvedType;
  if (options.title !== undefined) result.title = options.title;
  if (options.description !== undefined) result.description = options.description;
  if (options.timeout !== undefined) {
    result.duration = options.timeout <= 0 ? Number.POSITIVE_INFINITY : options.timeout;
  }
  if (options.priority !== undefined) {
    result.priority = options.priority === "high" ? "assertive" : "polite";
  }
  if (options.onClose || options.onRemove) {
    result.onDismiss = () => {
      options.onClose?.();
      options.onRemove?.();
    };
  }
  return result;
}

interface CompatToastManager {
  add: (options: ToastManagerAddOptions<ThreadToastData>) => string;
  update: (id: string, options: ToastManagerUpdateOptions<ThreadToastData>) => void;
  close: (id?: string) => void;
  setDefaultTimeout: (timeout: number | undefined) => void;
  readonly toaster: ReturnType<typeof createToaster<ReactNode>>;
}

function clearToastAnnouncers(text?: string) {
  if (typeof document === "undefined") return;
  for (const node of document.querySelectorAll<HTMLElement>("[data-ui-sdk-announcer]")) {
    if (!text || node.textContent === text) {
      node.textContent = "";
    }
  }
}

function createCompatToastManager(): CompatToastManager {
  const toaster = createToaster<ReactNode>({ duration: 5000 });
  const metaById = new Map<string, InternalToastMeta>();
  let defaultTimeout: number | undefined;

  toaster.subscribe(() => {
    if (metaById.size === 0) return;
    const activeIds = new Set(toaster.toasts().map((entry) => entry.id));
    for (const key of metaById.keys()) {
      if (!activeIds.has(key)) {
        metaById.delete(key);
      }
    }
  });

  return {
    toaster,
    setDefaultTimeout(timeout) {
      defaultTimeout = timeout;
    },
    add(options) {
      const effectiveOptions =
        options.timeout === undefined && defaultTimeout !== undefined
          ? { ...options, timeout: defaultTimeout }
          : options;
      const coreOptions = toCoreToastOptions(effectiveOptions);
      const id = toaster(coreOptions);
      if (coreOptions.data) {
        metaById.set(id, coreOptions.data as InternalToastMeta);
      }
      return id;
    },
    update(id, options) {
      const prev = metaById.get(id);
      const existing = toaster.toasts().find((entry) => entry.id === id);
      const effectiveOptions =
        options.timeout === undefined &&
        defaultTimeout !== undefined &&
        options.type !== undefined &&
        options.type !== "loading" &&
        existing?.type === "loading"
          ? { ...options, timeout: defaultTimeout }
          : options;
      const coreOptions = toCoreToastOptions(effectiveOptions, prev);
      if (coreOptions.data) {
        metaById.set(id, coreOptions.data as InternalToastMeta);
      }
      toaster.update(id, coreOptions);
    },
    close(id) {
      if (id !== undefined) {
        const existing = toaster.toasts().find((entry) => entry.id === id);
        const titleText = typeof existing?.title === "string" ? existing.title : undefined;
        metaById.delete(id);
        toaster.dismiss(id);
        clearToastAnnouncers(titleText);
        if (titleText) {
          setTimeout(() => {
            if (!toaster.toasts().some((entry) => entry.title === titleText)) {
              clearToastAnnouncers(titleText);
            }
          }, 120);
        }
      } else {
        metaById.clear();
        toaster.dismiss();
        clearToastAnnouncers();
      }
    },
  };
}

interface AnchoredToastRecord {
  readonly id: string;
  readonly type: string | undefined;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly actionProps: ComponentPropsWithoutRef<"button"> | undefined;
  readonly positionerProps: ToastPositionerOptions | undefined;
  readonly data: ThreadToastData | undefined;
  readonly onClose: (() => void) | undefined;
  readonly onRemove: (() => void) | undefined;
}

function createAnchoredToastStore() {
  let nextId = 1;
  let records: AnchoredToastRecord[] = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const close = (id?: string) => {
    if (id === undefined) {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (records.length === 0) return;
      for (const record of records) {
        record.onClose?.();
        record.onRemove?.();
      }
      records = [];
      emit();
      return;
    }
    const timer = timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(id);
    }
    const existing = records.find((record) => record.id === id);
    if (!existing) return;
    existing.onClose?.();
    existing.onRemove?.();
    records = records.filter((record) => record.id !== id);
    emit();
  };

  let defaultTimeout: number | undefined;

  const scheduleDismiss = (id: string, timeoutMs: number | undefined) => {
    const existingTimer = timers.get(id);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    const ms = timeoutMs === undefined ? (defaultTimeout ?? 5000) : timeoutMs;
    if (ms <= 0 || !Number.isFinite(ms)) return;
    timers.set(
      id,
      setTimeout(() => {
        close(id);
      }, ms),
    );
  };

  return {
    setDefaultTimeout(timeout: number | undefined) {
      defaultTimeout = timeout;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return records;
    },
    add(options: ToastManagerAddOptions<ThreadToastData>): string {
      const id = options.id ?? `anchored-toast-${nextId++}`;
      const record: AnchoredToastRecord = {
        id,
        type: options.type,
        title: options.title,
        description: options.description,
        actionProps: options.actionProps,
        positionerProps: options.positionerProps,
        data: options.data,
        onClose: options.onClose,
        onRemove: options.onRemove,
      };
      records = [...records.filter((item) => item.id !== id), record];
      scheduleDismiss(id, options.timeout);
      emit();
      return id;
    },
    update(id: string, options: ToastManagerUpdateOptions<ThreadToastData>) {
      const existing = records.find((item) => item.id === id);
      if (!existing) return;
      const updated: AnchoredToastRecord = {
        id,
        type: options.type !== undefined ? options.type : existing.type,
        title: options.title !== undefined ? options.title : existing.title,
        description: options.description !== undefined ? options.description : existing.description,
        actionProps: "actionProps" in options ? options.actionProps : existing.actionProps,
        positionerProps:
          options.positionerProps !== undefined
            ? options.positionerProps
            : existing.positionerProps,
        data: options.data !== undefined ? options.data : existing.data,
        onClose: options.onClose !== undefined ? options.onClose : existing.onClose,
        onRemove: options.onRemove !== undefined ? options.onRemove : existing.onRemove,
      };
      records = records.map((item) => (item.id === id ? updated : item));
      if (options.timeout !== undefined) scheduleDismiss(id, options.timeout);
      emit();
    },
    close,
  };
}

const toastManager = createCompatToastManager();
const anchoredToastManager = createAnchoredToastStore();
type ToastId = string;
const threadToastVisibleTimeoutRemainingMs = new Map<ToastId, number>();

const TOAST_ICONS = {
  error: CircleAlertIcon,
  info: InfoIcon,
  loading: Spinner,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
} as const;

const ERROR_DESCRIPTION_CLAMP_MIN_CHARS = 180;
function errorDescriptionClampClass(type: unknown, description: unknown): string | undefined {
  if (type !== "error" || typeof description !== "string") {
    return undefined;
  }
  if (description.length < ERROR_DESCRIPTION_CLAMP_MIN_CHARS) {
    return undefined;
  }
  return "line-clamp-4";
}

const toastCornerDismissClass = "pointer-events-auto absolute z-20 -top-1.5 -right-1.5";
const toastCornerOrbClass = cn(
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-popover/92 text-muted-foreground shadow-sm outline-none backdrop-blur-sm",
  "transition-[color,background-color,box-shadow] hover:bg-popover hover:text-foreground",
  "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
);

function handleToastDismissClick(
  manager: { close: (id: string) => void },
  toastId: ToastId,
  onClose: (() => void) | undefined,
) {
  onClose?.();
  manager.close(toastId);
}

function CopyErrorButton({ text }: { text: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "error-message",
      unavailableMessage: msg("Clipboard API is unavailable while copying error-message."),
      failureMessage: msg("Failed to copy error-message to the clipboard."),
    },
  });
  const gt = useGT();
  const label = isCopied ? gt`Copied error` : gt`Copy error`;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={label}
          className="[--control-icon-color:currentColor] rounded-md text-muted-foreground/80 hover:bg-transparent hover:text-muted-foreground"
          onClick={() => copyToClipboard(text)}
        />
      }
      label={label}
    >
      {isCopied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}

const toastExpandablePanelClassName =
  "mt-2 max-h-40 min-h-0 overflow-y-auto overscroll-contain pr-0.5 select-text";

function ToastExpandableSection({
  children,
  labels,
}: {
  children: ReactNode;
  labels: { expand?: string; collapse?: string };
}) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  const expandLabel = labels.expand ?? gt`Show details`;
  const collapseLabel = labels.collapse ?? gt`Hide details`;

  return (
    <div className="min-w-0">
      <button
        aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        {open ? (
          <ChevronUpIcon className="size-3.5 shrink-0 opacity-80" strokeWidth={2.25} />
        ) : (
          <ChevronDownIcon className="size-3.5 shrink-0 opacity-80" strokeWidth={2.25} />
        )}
        {open ? collapseLabel : expandLabel}
      </button>
      {open ? <div className={toastExpandablePanelClassName}>{children}</div> : null}
    </div>
  );
}

function ToastDescriptionAndExpandable({
  toastData,
  toastDescription,
  toastType,
  usePrimitive = true,
}: {
  toastData: ThreadToastData | undefined;
  toastDescription: ReactNode;
  toastType: unknown;
  usePrimitive?: boolean;
}) {
  const expandableContent = toastData?.expandableContent;
  const labels = toastData?.expandableLabels ?? {};
  const descriptionTrigger = toastData?.expandableDescriptionTrigger ?? false;
  const gt = useGT();
  const descriptionClassName = cn(
    "min-w-0 select-text wrap-break-word text-muted-foreground",
    errorDescriptionClampClass(toastType, toastDescription),
  );
  const [open, setOpen] = useState(false);

  const renderDescription = (className: string) =>
    usePrimitive ? (
      <ToastDescriptionPrimitive className={className} data-slot="toast-description" />
    ) : toastDescription != null ? (
      <div className={className} data-slot="toast-description">
        {toastDescription}
      </div>
    ) : null;

  if (!expandableContent) {
    return renderDescription(descriptionClassName);
  }

  if (!descriptionTrigger) {
    return (
      <>
        {renderDescription(descriptionClassName)}
        <ToastExpandableSection labels={labels}>{expandableContent}</ToastExpandableSection>
      </>
    );
  }

  const expandLabel = labels.expand ?? gt`Show details`;
  const collapseLabel = labels.collapse ?? gt`Hide details`;

  const toggle = () => setOpen((v) => !v);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  };

  return (
    <>
      <SharedTooltipTrigger
        render={
          <div
            aria-label={open ? collapseLabel : expandLabel}
            aria-expanded={open}
            className={cn(
              "group flex min-w-0 w-full cursor-pointer select-none items-start gap-1.5 rounded-sm text-left outline-none ring-offset-background",
              "transition-colors hover:bg-muted/40",
              "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            )}
            onClick={toggle}
            onKeyDown={onKeyDown}
            role="button"
            tabIndex={0}
          />
        }
        label={open ? collapseLabel : expandLabel}
      >
        <div className="min-w-0 flex-1">
          {renderDescription(
            cn(
              "min-w-0 select-none wrap-break-word text-muted-foreground",
              errorDescriptionClampClass(toastType, toastDescription),
              "underline-offset-2 decoration-muted-foreground/60 group-hover:underline",
            ),
          )}
        </div>
        {open ? (
          <ChevronUpIcon
            aria-hidden
            className="size-3.5 h-lh shrink-0 text-muted-foreground opacity-80"
            strokeWidth={2.25}
          />
        ) : (
          <ChevronDownIcon
            aria-hidden
            className="size-3.5 h-lh shrink-0 text-muted-foreground opacity-80"
            strokeWidth={2.25}
          />
        )}
      </SharedTooltipTrigger>
      {open ? <div className={toastExpandablePanelClassName}>{expandableContent}</div> : null}
    </>
  );
}

type ToastIconComponent = (typeof TOAST_ICONS)[keyof typeof TOAST_ICONS];

interface ToastBodyDescriptor {
  readonly Icon: ToastIconComponent | null | undefined;
  readonly stackedActionLayout: boolean;
  readonly actionVariant: NonNullable<ThreadToastData["actionVariant"]>;
  readonly secondaryActionVariant: NonNullable<ThreadToastData["secondaryActionVariant"]>;
  readonly copyErrorText: string | null;
  readonly hasTrailingControls: boolean;
  readonly inlineContentEndPad: string;
}

function deriveToastBodyDescriptor(toast: {
  readonly type?: string | undefined;
  readonly description?: unknown;
  readonly actionProps?: unknown;
  readonly data?: ThreadToastData | undefined;
}): ToastBodyDescriptor {
  const Icon = toast.type ? TOAST_ICONS[toast.type as keyof typeof TOAST_ICONS] : null;
  const stackedActionLayout =
    hasVisibleToastAction(toast.actionProps) && toast.data?.actionLayout === "stacked-end";
  const actionVariant: NonNullable<ThreadToastData["actionVariant"]> =
    toast.data?.actionVariant ?? "default";
  const secondaryActionVariant: NonNullable<ThreadToastData["secondaryActionVariant"]> =
    toast.data?.secondaryActionVariant ?? "outline";
  const copyErrorText =
    toast.type === "error" && typeof toast.description === "string" && !toast.data?.hideCopyButton
      ? toast.description
      : null;
  const hasAdditionalActions = (toast.data?.additionalActions?.length ?? 0) > 0;
  const hasSecondaryAction = toast.data?.secondaryActionProps !== undefined;
  const hasTrailingControls =
    copyErrorText !== null ||
    hasVisibleToastAction(toast.actionProps) ||
    hasAdditionalActions ||
    hasSecondaryAction;
  const inlineContentEndPad = hasTrailingControls ? "pr-6" : "pr-3.5";
  return {
    Icon,
    stackedActionLayout,
    actionVariant,
    secondaryActionVariant,
    copyErrorText,
    hasTrailingControls,
    inlineContentEndPad,
  };
}

interface ToastBodyContentProps extends ToastBodyDescriptor {
  readonly actionProps: ComponentPropsWithoutRef<"button"> | undefined;
  readonly toastData: ThreadToastData | undefined;
  readonly toastTitle?: ReactNode;
  readonly toastDescription: ReactNode;
  readonly toastType: unknown;
  readonly usePrimitive?: boolean;
}

function ToastBodyContent({
  stackedActionLayout,
  Icon,
  copyErrorText,
  actionProps,
  actionVariant,
  secondaryActionVariant,
  hasTrailingControls,
  toastData,
  toastTitle,
  toastDescription,
  toastType,
  usePrimitive = true,
}: ToastBodyContentProps) {
  const additionalActions = toastData?.additionalActions ?? [];
  const secondaryActionProps = toastData?.secondaryActionProps;
  const leadingIcon = toastData?.leadingIcon;
  const { className: secondaryActionClassName, ...secondaryActionRest } =
    secondaryActionProps ?? {};
  const { className: actionClassName, children: actionChildren, ...actionRest } = actionProps ?? {};

  return (
    <>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col gap-0.5",
          stackedActionLayout ? "pr-5" : "flex-1",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 gap-2",
            !stackedActionLayout && !hasTrailingControls && "pr-6",
          )}
        >
          {leadingIcon ? (
            <div
              className="flex h-lh w-4 shrink-0 items-center justify-center"
              data-slot="toast-icon"
            >
              {leadingIcon}
            </div>
          ) : Icon ? (
            <div
              className="[&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
              data-slot="toast-icon"
            >
              <Icon className="in-data-[type=error]:text-destructive in-data-[type=info]:text-info in-data-[type=success]:text-success in-data-[type=warning]:text-warning in-data-[type=loading]:opacity-80" />
            </div>
          ) : null}
          {usePrimitive ? (
            <ToastTitlePrimitive
              className="min-w-0 wrap-break-word font-medium"
              data-slot="toast-title"
            />
          ) : toastTitle != null ? (
            <div className="min-w-0 wrap-break-word font-medium" data-slot="toast-title">
              {toastTitle}
            </div>
          ) : null}
        </div>
        <ToastDescriptionAndExpandable
          toastData={toastData}
          toastDescription={toastDescription}
          toastType={toastType}
          usePrimitive={usePrimitive}
        />
      </div>
      {hasTrailingControls ? (
        <div
          className={cn(
            "flex items-center gap-1.5",
            stackedActionLayout ? "w-full flex-wrap justify-end" : "shrink-0",
          )}
        >
          {copyErrorText !== null ? <CopyErrorButton text={copyErrorText} /> : null}
          {additionalActions.map(({ id, props: { className, ...props } }) => (
            <Button
              {...props}
              className={className}
              key={id}
              size="xs"
              type="button"
              variant={secondaryActionVariant}
            />
          ))}
          {secondaryActionProps ? (
            <Button
              {...secondaryActionRest}
              className={secondaryActionClassName}
              size="xs"
              type="button"
              variant={secondaryActionVariant}
            />
          ) : null}
          {hasVisibleToastAction(actionProps) ? (
            <button
              {...actionRest}
              className={cn(
                buttonVariants({ size: "xs", variant: actionVariant }),
                "shrink-0",
                actionClassName,
              )}
              data-slot="toast-action"
              type={actionRest.type ?? "button"}
            >
              {actionChildren}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

type ToastPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

interface ToastProviderProps {
  children?: ReactNode;
  position?: ToastPosition | undefined;
  timeout?: number | undefined;
  limit?: number | undefined;
}

function useActiveThreadRefFromRoute(): ScopedThreadRef | null {
  const routeTarget = useThreadRouteTarget();
  const activeDraftSession = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );

  if (routeTarget?.kind === "server") {
    return routeTarget.threadRef;
  }
  if (routeTarget?.kind === "draft" && activeDraftSession) {
    return {
      environmentId: activeDraftSession.environmentId,
      threadId: activeDraftSession.threadId,
    };
  }
  return null;
}

function ThreadToastVisibleAutoDismiss({
  toastId,
  dismissAfterVisibleMs,
}: {
  toastId: ToastId;
  dismissAfterVisibleMs: number | undefined;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss timer that pauses on visibilitychange, focus and blur so it only counts visible time
  useEffect(() => {
    if (!dismissAfterVisibleMs || dismissAfterVisibleMs <= 0) return;
    if (typeof window === "undefined" || typeof document === "undefined") return;

    let remainingMs = threadToastVisibleTimeoutRemainingMs.get(toastId) ?? dismissAfterVisibleMs;
    let startedAtMs: number | null = null;
    let timeoutId: number | null = null;
    let closed = false;

    const clearTimer = () => {
      if (timeoutId === null) return;
      window.clearTimeout(timeoutId);
      timeoutId = null;
    };

    const closeToast = () => {
      if (closed) return;
      closed = true;
      threadToastVisibleTimeoutRemainingMs.delete(toastId);
      toastManager.close(toastId);
    };

    const pause = () => {
      if (startedAtMs === null) return;
      remainingMs = Math.max(0, remainingMs - (Date.now() - startedAtMs));
      startedAtMs = null;
      clearTimer();
      threadToastVisibleTimeoutRemainingMs.set(toastId, remainingMs);
    };

    const start = () => {
      if (closed || startedAtMs !== null) return;
      if (remainingMs <= 0) {
        closeToast();
        return;
      }
      startedAtMs = Date.now();
      clearTimer();
      timeoutId = window.setTimeout(() => {
        remainingMs = 0;
        startedAtMs = null;
        closeToast();
      }, remainingMs);
    };

    const syncTimer = () => {
      const shouldRun = document.visibilityState === "visible" && document.hasFocus();
      if (shouldRun) {
        start();
        return;
      }
      pause();
    };

    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    window.addEventListener("focus", syncTimer);
    window.addEventListener("blur", syncTimer);

    return () => {
      document.removeEventListener("visibilitychange", syncTimer);
      window.removeEventListener("focus", syncTimer);
      window.removeEventListener("blur", syncTimer);
      pause();
      clearTimer();
    };
  }, [dismissAfterVisibleMs, toastId]);

  return null;
}

function consumeToastEscape(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Escape" || !event.currentTarget.contains(document.activeElement)) return;
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.stopPropagation();
  event.nativeEvent.stopPropagation();
}

let mountedToastProviders = 0;

function ensureToastViewportPopoverReset(doc: Document) {
  const styleId = "wrapper-toast-viewport-popover-reset";
  if (doc.getElementById(styleId)) return;
  const style = doc.createElement("style");
  style.id = styleId;
  style.textContent =
    '@layer ui-sdk { :where([data-slot="toast-viewport"][popover]) { position: fixed; inset: 16px 16px auto auto; width: min(22.5rem, calc(100vw - 2rem)); height: auto; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; overflow: visible; color: inherit; background: none; } }';
  doc.head.append(style);
}

function ToastProvider({ children, position = "top-right", timeout, limit }: ToastProviderProps) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs ToastProvider default timeout and cleans up global toast state when the last provider unmounts
  useEffect(() => {
    mountedToastProviders += 1;
    ensureToastViewportPopoverReset(document);
    toastManager.setDefaultTimeout(timeout);
    return () => {
      mountedToastProviders = Math.max(0, mountedToastProviders - 1);
      if (mountedToastProviders === 0) {
        toastManager.setDefaultTimeout(undefined);
        toastManager.close();
      }
    };
  }, [timeout]);

  return (
    <>
      {children}
      <Toasts position={position} limit={limit} />
    </>
  );
}

function parsePosition(position: ToastPosition): {
  side: "top" | "bottom";
  align: "start" | "center" | "end";
} {
  const side = position.startsWith("top") ? "top" : "bottom";
  const align = position.includes("left")
    ? "start"
    : position.includes("center")
      ? "center"
      : "end";
  return { side, align };
}

function Toasts({ position, limit }: { position: ToastPosition; limit?: number | undefined }) {
  const activeThreadRef = useActiveThreadRefFromRoute();
  const gt = useGT();
  const { side, align } = parsePosition(position);
  const notificationsLabel = gt({ context: "screen reader name of the toast area" })`Notifications`;

  return (
    <ToastRegionPrimitive
      toaster={toastManager.toaster}
      side={side}
      align={align}
      {...(limit !== undefined ? { maxVisible: limit } : {})}
      aria-label={notificationsLabel}
      data-position={position}
      render={(regionProps) => (
        <section
          {...regionProps}
          aria-label={notificationsLabel}
          data-position={position}
          data-slot="toast-viewport"
          role="region"
        />
      )}
      className={cn(
        "pointer-events-none fixed inset-auto z-100 m-0 flex w-[calc(100%-var(--toast-inset)*2)] max-w-90 overflow-visible border-0 bg-transparent p-0 [--toast-header-offset:var(--workspace-topbar-height)] [--toast-inset:--spacing(4)] sm:[--toast-inset:--spacing(8)] [&>ol]:relative [&>ol]:m-0 [&>ol]:w-full [&>ol]:list-none [&>ol]:p-0",
        "data-[position*=top]:top-[calc(var(--toast-inset)+var(--toast-header-offset))]",
        "data-[position*=bottom]:bottom-(--toast-inset)",
        "data-[position*=left]:left-(--toast-inset)",
        "data-[position*=right]:right-(--toast-inset)",
        "data-[position*=center]:-translate-x-1/2 data-[position*=center]:left-1/2",
      )}
    >
      {(toast: ToastData<ReactNode>, item: ToastItem<ReactNode>) => {
        const meta = toast.data as InternalToastMeta | undefined;
        const userData = meta?.userData;
        if (!shouldRenderThreadScopedToast(userData, activeThreadRef)) {
          return null;
        }
        const visibleToasts = toastManager.toaster
          .toasts()
          .filter((entry) =>
            shouldRenderThreadScopedToast(
              (entry.data as InternalToastMeta | undefined)?.userData,
              activeThreadRef,
            ),
          );
        const layout = buildVisibleToastLayout(
          visibleToasts.map((entry) => ({
            id: entry.id,
            transitionStatus:
              entry.id === toast.id && item.leaving ? ("ending" as const) : undefined,
          })),
        );
        const visibleIndex =
          layout.items.find((entry) => entry.toast.id === toast.id)?.visibleIndex ?? item.index;
        const hideCollapsedContent = shouldHideCollapsedToastContent(
          visibleIndex,
          layout.items.length,
        );
        const bodyDescriptor = deriveToastBodyDescriptor({
          type: toast.type,
          description: toast.description,
          actionProps: meta?.actionProps,
          data: userData,
        });
        const { stackedActionLayout, inlineContentEndPad } = bodyDescriptor;

        return (
          <ToastPrimitive
            className={cn(
              "dropdown-glass pointer-events-auto absolute z-[calc(9999-var(--toast-index))] w-full overflow-visible select-none rounded-lg text-popover-foreground shadow-xl shadow-black/25 [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s,height_.15s]",
              "data-[position*=right]:right-0 data-[position*=right]:left-auto",
              "data-[position*=left]:right-auto data-[position*=left]:left-0",
              "data-[position*=center]:right-0 data-[position*=center]:left-0",
              "data-[position*=top]:top-0 data-[position*=top]:bottom-auto data-[position*=top]:origin-top",
              "data-[position*=bottom]:top-auto data-[position*=bottom]:bottom-0 data-[position*=bottom]:origin-bottom",
              "after:absolute after:left-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full",
              "data-[position*=top]:after:top-full",
              "data-[position*=bottom]:after:bottom-full",
              visibleIndex > 0
                ? "not-data-expanded:[--toast-calc-height:var(--toast-front-height,var(--toast-height))] data-expanded:[--toast-calc-height:max(var(--toast-front-height,var(--toast-height)),var(--toast-height))]"
                : "[--toast-calc-height:max(var(--toast-front-height,var(--toast-height)),var(--toast-height))]",
              "[--toast-gap:--spacing(3)] [--toast-peek:--spacing(3)] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]",
              visibleIndex > 0
                ? "not-data-expanded:h-(--toast-calc-height) data-expanded:h-auto"
                : "h-auto",
              "data-[position*=top]:[--toast-calc-offset-y:calc(var(--toast-offset,0px)_+_var(--toast-index,0)_*_var(--toast-gap)_+_var(--toast-swipe-y,0px))]",
              "data-[position*=bottom]:[--toast-calc-offset-y:calc(var(--toast-offset,0px)_*_-1_+_var(--toast-index,0)_*_var(--toast-gap)_*_-1_+_var(--toast-swipe-y,0px))]",
              "data-[position*=top]:transform-[translateX(var(--toast-swipe-x,0px))_translateY(calc(var(--toast-swipe-y,0px)_+_(var(--toast-index,0)_*_var(--toast-peek))_+_(var(--toast-shrink)_*_var(--toast-calc-height))))_scale(var(--toast-scale))]",
              "data-[position*=bottom]:transform-[translateX(var(--toast-swipe-x,0px))_translateY(calc(var(--toast-swipe-y,0px)_-_(var(--toast-index,0)_*_var(--toast-peek))_-_(var(--toast-shrink)_*_var(--toast-calc-height))))_scale(var(--toast-scale))]",
              "data-position:data-expanded:transform-[translateX(var(--toast-swipe-x,0px))_translateY(var(--toast-calc-offset-y))]",
              "data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--toast-inset)))]",
              "data-[position*=bottom]:data-starting-style:transform-[translateY(calc(100%+var(--toast-inset)))]",
              "data-[position*=top]:data-[position*=right]:data-starting-style:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
              "data-ending-style:opacity-0",
              "data-ending-style:transform-[translateY(calc(100%+var(--toast-inset)))]",
              "data-[position*=top]:data-[position*=right]:data-ending-style:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
            )}
            data-position={position}
            role="dialog"
            onKeyDown={item.leaving ? undefined : consumeToastEscape}
          >
            <ThreadToastVisibleAutoDismiss
              dismissAfterVisibleMs={userData?.dismissAfterVisibleMs}
              toastId={toast.id}
            />
            <div className={toastCornerDismissClass}>
              <button
                aria-label={gt`Dismiss notification`}
                className={toastCornerOrbClass}
                data-slot="toast-close"
                onClick={() => handleToastDismissClick(toastManager, toast.id, userData?.onClose)}
                type="button"
              >
                <XIcon className="size-3" strokeWidth={2.25} />
              </button>
            </div>
            <div
              className={cn(
                // overflow-x:clip preserves visible vertical overflow; hidden would force overflow-y:auto
                // and clip detail panels.
                "pointer-events-auto min-h-0 overflow-y-visible pl-3.5 text-sm transition-opacity duration-250 [overflow-x:clip] [[data-slot=toast][data-expanded]_&]:opacity-100",
                stackedActionLayout
                  ? "flex flex-col gap-2 py-2.5 pr-3.5"
                  : cn("py-3", "flex items-center justify-between gap-1.5", inlineContentEndPad),
                hideCollapsedContent &&
                  "[[data-slot=toast]:not([data-expanded])_&]:pointer-events-none [[data-slot=toast]:not([data-expanded])_&]:opacity-0",
              )}
              data-slot="toast-content"
            >
              <ToastBodyContent
                {...bodyDescriptor}
                actionProps={meta?.actionProps}
                toastData={userData}
                toastDescription={toast.description}
                toastType={toast.type}
              />
            </div>
          </ToastPrimitive>
        );
      }}
    </ToastRegionPrimitive>
  );
}

let mountedAnchoredToastProviders = 0;

function AnchoredToastProvider({
  children,
  timeout,
}: {
  children?: ReactNode;
  timeout?: number | undefined;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted anchored toast providers and clears lingering global anchored toasts on unmount
  useEffect(() => {
    mountedAnchoredToastProviders += 1;
    anchoredToastManager.setDefaultTimeout(timeout);
    return () => {
      mountedAnchoredToastProviders = Math.max(0, mountedAnchoredToastProviders - 1);
      if (mountedAnchoredToastProviders === 0) {
        anchoredToastManager.setDefaultTimeout(undefined);
        anchoredToastManager.close();
      }
    };
  }, [timeout]);
  return (
    <>
      {children}
      <AnchoredToasts />
    </>
  );
}

function AnchoredToasts() {
  const toasts = useSyncExternalStore(
    anchoredToastManager.subscribe,
    anchoredToastManager.getSnapshot,
    anchoredToastManager.getSnapshot,
  );
  const activeThreadRef = useActiveThreadRefFromRoute();
  const gt = useGT();

  return (
    <div aria-live="polite" className="outline-none" data-slot="toast-viewport-anchored">
      {toasts
        .filter((toast) => shouldRenderThreadScopedToast(toast.data, activeThreadRef))
        .map((toast) => {
          const tooltipStyle = toast.data?.tooltipStyle ?? false;
          const positionerProps = toast.positionerProps;
          const anchor = positionerProps?.anchor;
          if (!anchor) return null;
          const rect = anchor.getBoundingClientRect();
          const sideOffset = positionerProps.sideOffset ?? 4;
          const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
          const placeBelow = rect.top < 80;
          const left = Math.max(8, Math.min(rect.left, Math.max(8, viewportWidth - 264)));
          const top = placeBelow ? rect.bottom + sideOffset : rect.top - sideOffset;
          const bodyDescriptor = deriveToastBodyDescriptor(toast);
          const { stackedActionLayout, inlineContentEndPad } = bodyDescriptor;

          return (
            <div
              className="fixed z-100 max-w-64"
              data-slot="toast-positioner"
              key={toast.id}
              style={{
                position: "fixed",
                left,
                top,
                maxWidth: "16rem",
                transform: placeBelow ? undefined : "translateY(-100%)",
              }}
            >
              <div
                className={cn(
                  "dropdown-glass relative overflow-visible text-balance text-popover-foreground text-xs shadow-xl shadow-black/25",
                  tooltipStyle ? "rounded-md" : "rounded-lg",
                )}
                data-slot="toast-popup"
                data-type={toast.type}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    handleToastDismissClick(anchoredToastManager, toast.id, toast.data?.onClose);
                  }
                }}
                role="dialog"
                tabIndex={0}
              >
                {tooltipStyle ? (
                  <div className="pointer-events-auto px-2 py-1">
                    <div data-slot="toast-title">{toast.title}</div>
                  </div>
                ) : (
                  <>
                    <div className={toastCornerDismissClass}>
                      <button
                        aria-label={gt`Dismiss notification`}
                        className={toastCornerOrbClass}
                        data-slot="toast-close"
                        onClick={() =>
                          handleToastDismissClick(
                            anchoredToastManager,
                            toast.id,
                            toast.data?.onClose,
                          )
                        }
                        type="button"
                      >
                        <XIcon className="size-3" strokeWidth={2.25} />
                      </button>
                    </div>
                    <div
                      className={cn(
                        "pointer-events-auto min-h-0 overflow-y-visible pl-3.5 text-sm [overflow-x:clip]",
                        stackedActionLayout
                          ? "flex flex-col gap-2 py-2.5 pr-3.5"
                          : cn(
                              "py-3",
                              "flex items-center justify-between gap-1.5",
                              inlineContentEndPad,
                            ),
                      )}
                    >
                      <ToastBodyContent
                        {...bodyDescriptor}
                        actionProps={toast.actionProps}
                        toastData={toast.data}
                        toastTitle={toast.title}
                        toastDescription={toast.description}
                        toastType={toast.type}
                        usePrimitive={false}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          );
        })}
    </div>
  );
}

export { stackedThreadToast } from "./toastHelpers";
export type { StackedThreadToastOptions } from "./toastHelpers";

export {
  ToastProvider,
  type ToastPosition,
  toastManager,
  AnchoredToastProvider,
  anchoredToastManager,
};
