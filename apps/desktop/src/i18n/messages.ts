import { initializeGT } from "gt-i18n";

/**
 * `m` resolves a `msg()` message at call time. Pass numbers as strings so nothing reformats them
 * (a PID of 12345 would print "12,345"). Import it from here, not from gt-i18n: this module sets
 * GT up.
 */
export { m } from "gt-i18n";

void initializeGT({ defaultLocale: "en", locales: ["en"] });
