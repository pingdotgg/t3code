import { extendTailwindMerge } from "tailwind-merge";

/**
 * apps/web portals popups to <body>; the kit's sit in the top layer but still inherit from where
 * the view draws them, so reset the type a trigger's container may set (a `font-medium` header).
 */
export const POPUP_TYPE_RESET = "font-normal not-italic normal-case tracking-normal text-start";

/** The popup surface shared by menus, selects and popovers (apps/web's `dropdown-glass`). */
export const POPUP_SURFACE = `${POPUP_TYPE_RESET} dropdown-glass rounded-lg text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none will-change-[scale] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]`;

/** Enter/exit transition driven by the kit's `data-starting-style` / `data-ending-style`. */
export const POPUP_TRANSITION =
  "origin-(--transform-origin) transition-[scale,opacity] duration-150 data-starting-style:scale-98 data-starting-style:opacity-0 data-ending-style:scale-98 data-ending-style:opacity-0 data-instant:transition-none";

/** The positioner is a manual popover; `index.css` strips the UA popover box off this slot. */
export const POSITIONER_SLOT = "popup-positioner";

type ClassToken = string | false | null | undefined;

// Same extension as apps/web's `cn`, so custom sizes aren't read as colors.
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ["2xs", "3xs", "4xs", "5xs"] } },
});

/** Joins class tokens with later tokens winning conflicts, as apps/web's `cn` does. */
export const mergeClasses = (...tokens: ReadonlyArray<ClassToken>): string =>
  twMerge(tokens.filter((token): token is string => typeof token === "string" && token !== ""));

interface ClassBuilder {
  class(...tokens: ReadonlyArray<ClassToken>): unknown;
  attr(name: "class", value: string | undefined): unknown;
  readonly elementAttrs: { readonly class?: unknown };
}

const mergingPrototypes = new WeakMap<object, object>();

/**
 * Gives a primitive's root builder base classes and makes every later `.class(...)` merge into
 * what the element already has, so a caller's class wins a conflict with the base instead of
 * sitting beside it (Effect UI's own `.class` appends). Builder copies keep their prototype, so
 * the merging survives every chained call.
 */
export const withBaseClass = <B extends ClassBuilder>(
  builder: B,
  ...baseTokens: ReadonlyArray<ClassToken>
): B => {
  const proto = Object.getPrototypeOf(builder) as ClassBuilder;
  let merging = mergingPrototypes.get(proto);
  if (merging === undefined) {
    merging = Object.create(proto, {
      class: {
        value(this: ClassBuilder, ...tokens: ReadonlyArray<ClassToken>) {
          const current = this.elementAttrs.class;
          const merged = mergeClasses(typeof current === "string" ? current : undefined, ...tokens);
          return this.attr("class", merged === "" ? undefined : merged);
        },
      },
    }) as object;
    mergingPrototypes.set(proto, merging);
  }
  // Classes the caller set before handing the builder over win conflicts with the base.
  const existing = builder.elementAttrs.class;
  const rebased = Object.assign(Object.create(merging), builder) as B;
  return rebased.attr(
    "class",
    mergeClasses(...baseTokens, typeof existing === "string" ? existing : undefined) || undefined,
  ) as B;
};

/** apps/web's popover and menu popups sit 4px from their trigger; the kit defaults to 0. */
export const POPUP_SIDE_OFFSET = 4;
