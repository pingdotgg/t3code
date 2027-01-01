/** The user defaults iOS keeps its clock in. The switch is stored only when it differs from the region. */
export interface IosClockDefaults {
  readonly AppleICUForce24HourTime?: unknown;
  readonly AppleICUForce12HourTime?: unknown;
  readonly AppleLocale?: unknown;
}

export function iosUses24HourClock(defaults: IosClockDefaults): boolean | undefined {
  if (defaults.AppleICUForce24HourTime) return true;
  if (defaults.AppleICUForce12HourTime) return false;
  if (typeof defaults.AppleLocale !== "string") return undefined;
  // `en_US@rg=czzzzz` is English with the Czech Republic as the region.
  const [identifier = "", keywords = ""] = defaults.AppleLocale.split("@");
  const [language = "", ...subtags] = identifier.split("_");
  const region =
    /(?:^|;)rg=([a-z]{2}|\d{3})zzzz(?:;|$)/i.exec(keywords)?.[1]?.toUpperCase() ??
    subtags.find((subtag) => /^(?:[A-Z]{2}|\d{3})$/.test(subtag));
  if (!region) return undefined;
  const time = new Intl.DateTimeFormat(`${language}-${region}`, { hour: "numeric" });
  return !time.resolvedOptions().hour12;
}
