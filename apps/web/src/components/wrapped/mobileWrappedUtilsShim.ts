import { type CxOptions, cx } from "class-variance-authority";
import { twMerge } from "tailwind-merge";

/** The phone bundle's `~/lib/utils`: the real module also loads the composer's draft store. */
export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
