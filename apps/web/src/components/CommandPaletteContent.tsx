import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, type RefObject, useRef } from "react";

import { COPY_SHORTCUT, formatShortcutLabel } from "../keybindings";
import { Command, CommandFooter, CommandInput, CommandPanel } from "./ui/command";
import { Kbd, KbdGroup } from "./ui/kbd";

/**
 * Keeps typing out of the composer behind the modal: a view that replaces another
 * mounts with focus on the body, and enabling or disabling the input moves focus
 * between it and the dialog. Focus the user put on another control stays there.
 */
function claimFocusInOpenDialog(input: HTMLInputElement, disabled: boolean, isMount: boolean) {
  const active = input.ownerDocument.activeElement;
  const dialog = input.closest<HTMLElement>('[role="dialog"]');
  const onShell = !active || active === input.ownerDocument.body || active === dialog;
  // The opener may still have focus until the browser processes the workspace's inert flag.
  if (
    onShell ||
    active === input ||
    (isMount && (dialog?.contains(active) || active.closest("[inert]")))
  ) {
    (disabled ? dialog : input)?.focus();
  }
}

export interface PendingInputSelection {
  readonly value: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly direction: "forward" | "backward" | "none" | null;
}

export interface CommandPaletteInitialInput {
  readonly query: string | undefined;
  readonly selectionRef: RefObject<PendingInputSelection | null>;
}

function restorePendingSelection(
  input: HTMLInputElement,
  pendingSelectionRef: RefObject<PendingInputSelection | null> | undefined,
) {
  const selection = pendingSelectionRef?.current;
  if (!pendingSelectionRef || !selection) return;
  pendingSelectionRef.current = null;
  if (input.value !== selection.value) return;
  input.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
}

type CommandPaletteContentProps = Omit<ComponentProps<typeof Command>, "children"> & {
  readonly children: ReactNode;
  readonly escapeLabel?: ReactNode;
  readonly footerActionLabel?: ReactNode;
  readonly footerTrailing?: ReactNode;
  readonly inputAccessory?: ReactNode;
  readonly inputProps: ComponentProps<typeof CommandInput>;
  readonly captureSelectionRef?: RefObject<PendingInputSelection | null>;
  readonly pendingSelectionRef?: RefObject<PendingInputSelection | null> | undefined;
  readonly panelSize?: "list" | "tall-list" | "fill";
  readonly showBackHint?: boolean;
  readonly showCopyThreadHint?: boolean;
  readonly testId?: string;
};

export function CommandPaletteContent({
  children,
  escapeLabel,
  footerActionLabel,
  footerTrailing,
  inputAccessory,
  inputProps,
  captureSelectionRef,
  pendingSelectionRef,
  panelSize = "list",
  showBackHint,
  showCopyThreadHint,
  testId,
  ...commandProps
}: CommandPaletteContentProps) {
  const gt = useGT();
  const inputDisabled = Boolean(inputProps.disabled);
  const mountedInputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="contents" data-testid={testId}>
      <Command {...commandProps}>
        <div className="relative">
          <CommandInput
            autoFocus={false}
            {...inputProps}
            ref={(input) => {
              if (!input) {
                // Read the old input at detachment, including caret moves that never changed its value.
                const previous = mountedInputRef.current;
                if (captureSelectionRef && previous) {
                  captureSelectionRef.current = {
                    value: previous.value,
                    start: previous.selectionStart,
                    end: previous.selectionEnd,
                    direction: previous.selectionDirection,
                  };
                }
                return;
              }
              const isMount = mountedInputRef.current !== input;
              mountedInputRef.current = input;
              restorePendingSelection(input, pendingSelectionRef);
              claimFocusInOpenDialog(input, inputDisabled || input.disabled, isMount);
            }}
          />
          {inputAccessory}
        </div>
        <CommandPanel
          className={
            panelSize === "fill"
              ? "flex min-h-0 flex-1 flex-col"
              : panelSize === "tall-list"
                ? "max-h-[min(34rem,76vh)]"
                : "flex max-h-[min(28rem,70vh)] min-h-0 flex-col"
          }
        >
          {children}
        </CommandPanel>
        <CommandFooter className="max-sm:flex-col max-sm:items-start">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <KbdGroup>
              <Kbd>
                <ArrowUpIcon />
              </Kbd>
              <Kbd>
                <ArrowDownIcon />
              </Kbd>
              <span>
                <T>Navigate</T>
              </span>
            </KbdGroup>
            {footerActionLabel !== undefined ? (
              <KbdGroup>
                <Kbd>Enter</Kbd>
                <span>{footerActionLabel}</span>
              </KbdGroup>
            ) : null}
            {showCopyThreadHint ? (
              // Wraps on narrow screens, so the footer would change height between rows.
              <KbdGroup className="max-sm:hidden">
                <Kbd>{formatShortcutLabel(COPY_SHORTCUT)}</Kbd>
                <span>{gt`Copy thread`}</span>
              </KbdGroup>
            ) : null}
            {showBackHint ? (
              <KbdGroup>
                <Kbd>Backspace</Kbd>
                <span>
                  <T>Back</T>
                </span>
              </KbdGroup>
            ) : null}
            <KbdGroup>
              <Kbd>Esc</Kbd>
              <span>{escapeLabel ?? <T>Close</T>}</span>
            </KbdGroup>
          </div>
          {footerTrailing}
        </CommandFooter>
      </Command>
    </div>
  );
}
