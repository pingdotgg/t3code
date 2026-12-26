import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  FileIcon,
  FolderIcon,
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  PaperclipIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { T, useGT } from "gt-react";

import { CompactComposerControlsMenu } from "../components/chat/CompactComposerControlsMenu";
import { ComposerControlIcon, ComposerSelectControl } from "../components/chat/ComposerControl";
import { useComposerMenuProps } from "../components/chat/composerEventScope";
import type { RuntimeModeOption } from "../components/chat/ComposerFooterControls";
import { useComposerMenuState } from "../components/chat/useComposerMenuState";
import { resolveRestingComposerControlsLayout } from "../components/composerFooterLayout";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Select, SelectItem, SelectPopup } from "../components/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { observeResize } from "../lib/observeResize";
import { cn } from "../lib/utils";
import { measureComposerFooterControls } from "./composerFooterMeasurement";
import {
  COMPOSER_CONTROL_ICON_TRIGGER_CLASS,
  COMPOSER_CONTROL_ROW_CLASS,
  COMPOSER_CONTROL_SEPARATOR_CLASS,
  COMPOSER_CONTROL_TEXT_TRIGGER_CLASS,
  COMPOSER_FOOTER_PADDING_CLASS,
} from "./composerLookStyles";

export interface CueComposerFooterAttach {
  readonly input: ReactNode;
  readonly open: () => void;
  readonly onPickFolder?: (() => void) | undefined;
  readonly onAddSecret?: (() => void) | undefined;
}

export interface CueComposerFooterProps {
  /** Upstream's hidden file input and attach actions, or null without attachments. */
  attach: CueComposerFooterAttach | null;
  /**
   * Upstream's model picker, labelled "Provider · Model" by `ComposerFooterModelPicker`. It also
   * carries effort and context, after the model name and in its popup.
   */
  modelPicker: ReactNode;
  /** Upstream's "Open provider settings" control, shown instead of the controls when set. */
  providerUnavailableControl: ReactNode;
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  /** Upstream's context ring and send, stop and queue actions. */
  primaryActions: ReactNode;
  className?: string | undefined;
}

const ICON_ONLY_BLOCK_CLASS =
  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative";

function FooterSeparator() {
  return (
    <span
      aria-hidden="true"
      data-composer-footer-separator=""
      className={COMPOSER_CONTROL_SEPARATOR_CLASS}
    />
  );
}

/** V1's paperclip: opens the file picker directly, or a menu when folder/secret attach is available. */
function AttachControl(props: {
  open: () => void;
  onPickFolder?: (() => void) | undefined;
  onAddSecret?: (() => void) | undefined;
}) {
  const gt = useGT();
  const floatingLayerProps = useComposerMenuProps();
  if (props.onPickFolder === undefined && props.onAddSecret === undefined) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-composer-footer-attach=""
              aria-label={gt`Attach files`}
              className={COMPOSER_CONTROL_ICON_TRIGGER_CLASS}
              onPointerDown={(event) => event.preventDefault()}
              onClick={props.open}
            />
          }
        >
          <PaperclipIcon aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Attach files</T>
        </TooltipPopup>
      </Tooltip>
    );
  }
  const label =
    props.onAddSecret === undefined
      ? gt`Attach files or a folder`
      : props.onPickFolder === undefined
        ? gt`Attach files or a secret`
        : gt`Attach`;
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  data-composer-footer-attach=""
                  aria-label={label}
                  className={COMPOSER_CONTROL_ICON_TRIGGER_CLASS}
                  onPointerDown={(event) => event.preventDefault()}
                />
              }
            />
          }
        >
          <PaperclipIcon aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" side="top" {...floatingLayerProps}>
        <MenuItem onClick={props.open}>
          <FileIcon />
          <T context="attach menu item, opens a file picker">Files…</T>
        </MenuItem>
        {props.onPickFolder ? (
          <MenuItem onClick={props.onPickFolder}>
            <FolderIcon />
            <T context="attach menu item, opens a folder picker">Folder…</T>
          </MenuItem>
        ) : null}
        {props.onAddSecret ? (
          <MenuItem onClick={props.onAddSecret}>
            <KeyRoundIcon />
            <T context="attach menu item, opens a dialog to add an API key or password to the message">
              Secret…
            </T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/**
 * Fit the controls into their row: measure natural widths, then drop trailing
 * labels and move trailing blocks into the overflow menu, as V1's footer did.
 */
interface ComposerFooterControlsLayout {
  readonly hiddenCount: number;
  readonly iconOnlyCount: number;
}

function measureFooterRow(
  row: HTMLDivElement,
  setLayout: (
    update: (current: ComposerFooterControlsLayout) => ComposerFooterControlsLayout,
  ) => void,
) {
  const measurement = measureComposerFooterControls(row);
  setLayout((current) => {
    const next = resolveRestingComposerControlsLayout({
      ...measurement,
      hostWidth: row.clientWidth,
      previous: { ...current, visible: true },
    });
    const iconOnlyCount = next.iconOnlyCount ?? 0;
    return next.hiddenCount === current.hiddenCount && iconOnlyCount === current.iconOnlyCount
      ? current
      : { hiddenCount: next.hiddenCount, iconOnlyCount };
  });
}

function useComposerFooterControlsLayout() {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<ComposerFooterControlsLayout>({
    hiddenCount: 0,
    iconOnlyCount: 0,
  });

  // The fit is measured from the DOM before paint and only changes when the row's widths do.
  useLayoutEffect(() => {
    if (row) measureFooterRow(row, setLayout);
  }, [row]);
  useEffect(() => {
    if (!row) return;
    const measure = () => measureFooterRow(row, setLayout);
    let stopObserving = () => {};
    const observeControls = () => {
      stopObserving();
      stopObserving = observeResize(
        [
          row,
          ...row.querySelectorAll<HTMLElement>(
            "[data-composer-footer-block], [data-composer-control-label], [data-chat-provider-model-picker-label]",
          ),
        ],
        measure,
      );
      measure();
    };
    observeControls();
    const mutations = new MutationObserver(observeControls);
    mutations.observe(row, { childList: true, subtree: true, characterData: true });
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      stopObserving();
      mutations.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [row]);

  return { attachRow: setRow, ...layout };
}

/**
 * The access label ("Full access", "Supervised"), as V1's runtime control
 * showed it, with upstream's access list as its menu. When the row runs out
 * of room it folds to a lock first (open for full access), as V1's did.
 */
function AccessControl(props: {
  runtimeMode: RuntimeMode;
  options: ReadonlyArray<RuntimeModeOption>;
  hidden: boolean;
  onChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const floatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const option = props.options.find((candidate) => candidate.mode === props.runtimeMode);
  const label = option?.label ?? props.runtimeMode;
  const Icon = props.runtimeMode === "full-access" ? LockOpenIcon : LockIcon;
  // Both stay mounted: the footer's measurement reads the label's width while
  // the lock stands in for it (`data-composer-block-icon-only`).
  return (
    <Tooltip>
      <Select
        open={open}
        onOpenChange={setOpen}
        value={props.runtimeMode}
        onValueChange={(value) => {
          if (value) props.onChange(value);
        }}
      >
        <TooltipTrigger
          render={
            <ComposerSelectControl
              className={COMPOSER_CONTROL_TEXT_TRIGGER_CLASS}
              data-composer-shortcut="composer.mode"
              data-composer-footer-access={props.runtimeMode}
              aria-label={gt`Access: ${{ mode: label }}`}
              data-track="composer.runtime_mode"
            />
          }
        >
          <span
            data-composer-control-compact-icon
            className="pointer-events-none invisible absolute"
          >
            <ComposerControlIcon icon={Icon} />
          </span>
          <span data-composer-control-label>{label}</span>
        </TooltipTrigger>
        <SelectPopup alignItemWithTrigger={false} {...floatingLayerProps}>
          {props.options.map((candidate) => {
            const OptionIcon = candidate.icon;
            return (
              <SelectItem
                key={candidate.mode}
                value={candidate.mode}
                hideIndicator
                className="min-w-64"
              >
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <OptionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    {candidate.label}
                  </span>
                  <span className="text-muted-foreground text-xs leading-4">
                    {candidate.description}
                  </span>
                </div>
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
      <TooltipPopup side="top">{option?.description ?? label}</TooltipPopup>
    </Tooltip>
  );
}

type FooterBlockId = "access";

/**
 * The composer footer in V1's layout, built from upstream's controls: attach,
 * mode, provider and model (with effort and context), access, then the context
 * ring and send on the right. Trailing blocks fold into upstream's overflow menu.
 *
 * Separators: exactly one between neighbours that are shown. Each one belongs
 * to the item that can be missing, on the side facing the model picker (which
 * is always there): the paperclip and the mode carry one after them, access
 * and the overflow trigger one before them. An absent or folded item
 * takes its separator along, and the measured widths include it. V1 drew no
 * separator before the overflow trigger.
 */
export function CueComposerFooter(props: CueComposerFooterProps) {
  const { attachRow, hiddenCount, iconOnlyCount } = useComposerFooterControlsLayout();
  // V1's folding: access loses its label to a lock first, then folds away.
  const blocks: FooterBlockId[] = ["access"];
  const hiddenBlocks = new Set(blocks.slice(Math.max(0, blocks.length - hiddenCount)));
  const renderBlock = (id: FooterBlockId, content: ReactNode) => {
    const index = blocks.indexOf(id);
    const hidden = hiddenBlocks.has(id);
    const iconOnly = index >= blocks.length - iconOnlyCount;
    return (
      <div
        data-composer-footer-block={id}
        data-composer-block-icon-only={iconOnly ? "true" : "false"}
        aria-hidden={hidden || undefined}
        inert={hidden || undefined}
        className={cn(
          "flex w-max min-w-max shrink-0 items-center gap-0.5",
          hidden && "pointer-events-none invisible absolute",
          iconOnly && ICON_ONLY_BLOCK_CLASS,
        )}
      >
        {content}
      </div>
    );
  };

  return (
    <div
      data-chat-composer-footer="true"
      data-composer-footer-surface="cue"
      className={cn(
        "flex min-w-0 flex-nowrap items-center justify-between gap-2",
        COMPOSER_FOOTER_PADDING_CLASS,
        props.className,
      )}
    >
      <div
        ref={attachRow}
        data-chat-composer-controls="left"
        data-chat-composer-footer-controls="true"
        className={COMPOSER_CONTROL_ROW_CLASS}
      >
        {props.providerUnavailableControl ?? (
          <>
            {props.attach ? (
              <>
                {props.attach.input}
                <AttachControl
                  open={props.attach.open}
                  onPickFolder={props.attach.onPickFolder}
                  onAddSecret={props.attach.onAddSecret}
                />
                <FooterSeparator />
              </>
            ) : null}
            {props.modelPicker}
            {renderBlock(
              "access",
              <>
                <FooterSeparator />
                <AccessControl
                  runtimeMode={props.runtimeMode}
                  options={props.runtimeModeOptions}
                  hidden={hiddenBlocks.has("access")}
                  onChange={props.onRuntimeModeChange}
                />
              </>,
            )}
            <div
              data-composer-footer-overflow
              aria-hidden={hiddenBlocks.size === 0 || undefined}
              inert={hiddenBlocks.size === 0 || undefined}
              className={cn(
                "flex shrink-0 items-center gap-0.5",
                hiddenBlocks.size === 0 && "pointer-events-none invisible absolute",
              )}
            >
              <FooterSeparator />
              <CompactComposerControlsMenu
                runtimeMode={props.runtimeMode}
                runtimeModeOptions={props.runtimeModeOptions}
                showPermissions
                hidden={hiddenBlocks.size === 0}
                triggerClassName={COMPOSER_CONTROL_ICON_TRIGGER_CLASS}
                onRuntimeModeChange={props.onRuntimeModeChange}
              />
            </div>
          </>
        )}
      </div>
      <div
        data-chat-composer-actions="right"
        data-chat-composer-transition-actions="true"
        className="flex shrink-0 flex-nowrap items-center justify-end gap-2"
      >
        {props.primaryActions}
      </div>
    </div>
  );
}
