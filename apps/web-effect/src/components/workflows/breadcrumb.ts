import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { Breadcrumb as UiBreadcrumb, inlineButtonClass } from "../../ui/index.ts";

// Thin aliases over src/ui's WorkspaceBreadcrumb and InlineButton, kept for existing imports.

export const Breadcrumb = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly label: string; readonly children: C },
) => UiBreadcrumb.Root(h, options);

export const BreadcrumbItem = <M>(h: Html.H<M>, options: { readonly current?: boolean } = {}) =>
  UiBreadcrumb.Item(h, options);

export const BreadcrumbSeparator = UiBreadcrumb.Separator;
export const BreadcrumbText = UiBreadcrumb.Text;

/** apps/web's `InlineButton`: text that acts, underlined on hover. */
export const INLINE_BUTTON_CLASS = inlineButtonClass();
