import type * as Renderer from "effect/ui/Renderer";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { Icons } from "../components/Icons.ts";
import type { InputSize } from "./Input.ts";
import * as InputGroup from "./InputGroup.ts";
import { Spinner } from "./Spinner.ts";

/**
 * A search field: magnifier (a spinner while `busy`), input and, while there is text and
 * `onClear` is given, a clear button. The input is named by `label`. With `clearOnEscape`,
 * Escape in a non-empty field clears it (through `onClear`, else `onUpdate("")`) and is
 * consumed, so it doesn't also close the page or dialog around it; in an empty field it passes.
 */
export const SearchInput = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    readonly onUpdate: (value: string) => M | undefined;
    /** Sent instead of `onUpdate` for a paste. */
    readonly onPaste?: ((value: string) => M | undefined) | undefined;
    readonly label: string;
    readonly placeholder?: string | undefined;
    readonly size?: InputSize | undefined;
    readonly variant?: InputGroup.InputGroupVariant | undefined;
    readonly height?: InputGroup.InputGroupHeight | undefined;
    readonly onClear?: M | undefined;
    readonly disabled?: boolean | undefined;
    readonly busy?: boolean | undefined;
    readonly clearOnEscape?: boolean | undefined;
    /** Sent on Enter, for a search that runs on submit. */
    readonly onEnter?: M | undefined;
    readonly autoFocus?: boolean | undefined;
    /** Names the input, so the caller can focus it with `HtmlCommand.focus`. */
    readonly inputRef?: Renderer.Ref<HTMLInputElement> | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
    /** The magnifier's size, where apps/web draws its 16px default instead of the field's. */
    readonly iconSize?: number | undefined;
  },
) => {
  const resolve = options.resolve ?? mSource;
  const iconSize =
    options.iconSize ?? (options.size === "sm" ? 12 : options.size === "lg" ? 16 : 13);
  const cleared = options.onClear ?? options.onUpdate("");
  const field = InputGroup.Input(h, {
    value: options.value,
    onUpdate: options.onUpdate,
    onPaste: options.onPaste,
    disabled: options.disabled,
  });
  const input = options.inputRef === undefined ? field : field.ref(options.inputRef);
  return InputGroup.Root(h, {
    size: options.size,
    variant: options.variant,
    height: options.height,
  })
    .attr("data-slot", "search-input")
    .attr("aria-busy", options.busy ? "true" : undefined)
    .children(
      InputGroup.Addon(h).children(
        options.busy
          ? Spinner(h, { size: iconSize, resolve }).attr("aria-hidden", "true")
          : Icons.search(h, iconSize),
      ),
      (options.clearOnEscape || options.onEnter !== undefined
        ? input.on(
            "keydown",
            ({ key, composing }) =>
              composing
                ? undefined
                : key === "Escape" && options.clearOnEscape && options.value.length > 0
                  ? cleared
                  : key === "Enter"
                    ? options.onEnter
                    : undefined,
            { preventDefault: true },
          )
        : input
      )
        .attr("type", "search")
        .attr("autofocus", options.autoFocus ? "" : undefined)
        .attr("aria-label", options.label)
        .attr("placeholder", options.placeholder ?? resolve(msg("Search...")))
        .class("pl-1.5"),
      options.onClear !== undefined && options.value.length > 0
        ? InputGroup.Addon(h, { align: "end" }).children(
            InputGroup.Button(h, { onPress: options.onClear })
              .attr("aria-label", resolve(msg`Clear ${{ field: options.label.toLowerCase() }}`))
              .children(Icons.x(h, 11)),
          )
        : null,
    );
};
