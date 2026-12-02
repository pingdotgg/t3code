import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import type { M, Msg as GtMsg } from "gt-i18n";

import { Settings, Slider as UiSlider } from "../../ui/index.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { DataSelectComponent } from "./DataSelect.ts";

/** A `Settings.Row` named by its search index id, with a reset that names its own action. */
export function SettingsRow<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  options: {
    /** The search item id; it anchors the row and names it unless `title` says otherwise. */
    readonly id?: string;
    readonly title?: string;
    readonly description?: View.Input<Msg>;
    readonly reset?: { readonly label: string; readonly onPress: Msg } | null;
    readonly control?: View.Input<Msg>;
    readonly badge?: View.Input<Msg>;
    readonly children?: C;
    readonly disabled?: boolean;
    /** Resolves the search index title named by `id`. */
    readonly m?: M;
  },
) {
  return Settings.Row(h, {
    id: options.id,
    title: options.title ?? (options.id ? settingTitle(options.id, options.m) : ""),
    description: options.description,
    badge: options.badge,
    reset: options.reset ? Settings.ResetButton(h, options.reset) : null,
    control: options.control,
    disabled: options.disabled,
    // An empty child list is no children, so the row keeps its even padding.
    ...(options.children === undefined || options.children.length === 0
      ? {}
      : { children: options.children }),
  });
}

export function Slider<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly id: string;
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly step: number;
    readonly unit: string;
    readonly onChange: (value: number) => Msg | undefined;
  },
) {
  return h.div.class("flex w-full items-center gap-3 sm:w-52").children(
    h.output
      .attr("for", options.id)
      .class(
        "min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground",
      )
      .children(`${options.value}${options.unit}`),
    h.div.class("min-w-0 flex-1").children(
      UiSlider(h, {
        key: options.id,
        label: options.label,
        value: options.value,
        min: options.min,
        max: options.max,
        step: options.step,
        onChange: (next) =>
          Number.isInteger(next) && next >= options.min && next <= options.max
            ? options.onChange(next)
            : undefined,
      }),
    ),
  );
}

const LINK_SLOT = "\u0000";

/**
 * A translated sentence with elements inside it: `message` places each link's slot where the
 * element goes, so translators keep the whole sentence and its word order.
 */
export function InlineLinks<Msg, const K extends string = string>(
  m: M,
  message: (slot: Readonly<Record<K, string>>) => string | GtMsg,
  links: Readonly<Record<K, View.Content<Msg>>>,
): Array<View.Content<Msg> | string> {
  const names = Object.keys(links) as Array<K>;
  const text = m(
    message(
      Object.fromEntries(names.map((name) => [name, `${LINK_SLOT}${name}${LINK_SLOT}`])) as Record<
        K,
        string
      >,
    ),
  );
  return text
    .split(LINK_SLOT)
    .map((part, index) => (index % 2 === 1 ? (links[part as K] ?? part) : part));
}

/**
 * apps/web's settings `Select` (a kit popup, not a native `<select>`). Keyed by `label` unless
 * `key` is given, so a view's selects need distinct labels.
 */
export function CoreSelect<Msg, V extends string>(
  h: Html.H<Msg>,
  options: {
    readonly key?: string;
    readonly label: string;
    readonly value: V | null;
    readonly options: ReadonlyArray<{
      readonly value: V;
      readonly label: string;
      /** The list's own wording, such as "Comfortable (default)"; the trigger shows `label`. */
      readonly menuLabel?: string | undefined;
    }>;
    readonly onChange: (value: V) => Msg | undefined;
    readonly placeholder?: string | undefined;
    readonly disabled?: boolean | undefined;
    /** Trigger width classes; defaults to apps/web's `w-full sm:w-auto sm:min-w-40`. */
    readonly width?: string | undefined;
    readonly size?: "sm" | undefined;
    readonly iconSet?: "voice-destination" | undefined;
  },
) {
  return DataSelectComponent(h, {
    key: options.key ?? options.label,
    props: {
      label: options.label,
      value: options.value,
      choices: options.options.map(({ value, label, menuLabel }) =>
        menuLabel === undefined ? { value, label } : { value, label, menuLabel },
      ),
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.disabled === undefined ? {} : { disabled: options.disabled }),
      ...(options.width === undefined ? {} : { width: options.width }),
      ...(options.iconSet === undefined ? {} : { iconSet: options.iconSet }),
    },
    onEmit: {
      Picked: ({ value }) => {
        const picked = options.options.find((option) => option.value === value);
        return picked === undefined ? undefined : options.onChange(picked.value);
      },
    },
  });
}
