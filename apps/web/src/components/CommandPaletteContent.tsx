import { T } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, type RefObject, useId, useRef } from "react";

import { AutocompleteInput } from "./ui/autocomplete";
import { Command, CommandFooter, CommandInput, CommandPanel } from "./ui/command";
import { Kbd, KbdGroup } from "./ui/kbd";
import { Label } from "./ui/label";

/**
 * Keeps typing out of the composer behind the modal: a view that replaces another
 * mounts with focus on the body, and enabling or disabling the input moves focus
 * between it and the dialog. Focus the user put on another control stays there.
 */
function claimFocusInOpenDialog(input: HTMLInputElement, disabled: boolean, isMount: boolean) {
  const active = input.ownerDocument.activeElement;
  const dialog = input.closest<HTMLElement>('[role="dialog"]');
  const onShell = !active || active === input.ownerDocument.body || active === dialog;
  if (onShell || active === input || (isMount && dialog?.contains(active))) {
    (disabled ? dialog : input)?.focus();
  }
}

export interface PendingInputSelection {
  readonly value: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly direction: "forward" | "backward" | "none" | null;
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
  /** For form steps, move the back button beside the label and keep the field outlined. */
  readonly inputLabel?: string | undefined;
  readonly inputProps: ComponentProps<typeof CommandInput>;
  readonly pendingSelectionRef?: RefObject<PendingInputSelection | null>;
  readonly panelSize?: "list" | "tall-list" | "fill";
  readonly showBackHint?: boolean;
  readonly testId?: string;
};

export function CommandPaletteContent({
  children,
  escapeLabel,
  footerActionLabel,
  footerTrailing,
  inputAccessory,
  inputLabel,
  inputProps,
  pendingSelectionRef,
  panelSize = "list",
  showBackHint,
  testId,
  ...commandProps
}: CommandPaletteContentProps) {
  const inputDisabled = Boolean(inputProps.disabled);
  const mountedInputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();
  const Input = inputLabel ? AutocompleteInput : CommandInput;
  return (
    <div className="contents" data-testid={testId}>
      <Command {...commandProps}>
        {inputLabel ? (
          <div className="flex items-center gap-2 px-4 pt-4 pb-2.5">
            {inputProps.startAddon}
            <Label htmlFor={inputId}>{inputLabel}</Label>
          </div>
        ) : null}
        <div className={inputLabel ? "flex items-center gap-2 px-4" : "relative"}>
          <Input
            autoFocus={false}
            {...inputProps}
            {...(inputLabel ? { id: inputId, startAddon: null, size: "lg" as const } : {})}
            ref={(input) => {
              if (!input) return;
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
