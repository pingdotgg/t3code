import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const accountInitials = (email: string) => {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
};

const accountHue = (email: string) => {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
};

/** apps/web AccountChip: an account's initials on a colour drawn from its email. */
export const AccountChip = <Msg>(h: Html.H<Msg>, m: M, email: string) => {
  const hue = accountHue(email);
  return h.span
    .attr("role", "img")
    .attr("aria-label", m(msg`Account ${{ initials: accountInitials(email) }}`))
    .attr("style", `background-color:oklch(0.85 0.08 ${hue});color:oklch(0.35 0.1 ${hue})`)
    .class(
      "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold",
    )
    .children(accountInitials(email));
};
