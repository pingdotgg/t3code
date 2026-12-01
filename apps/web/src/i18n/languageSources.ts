import type { LanguageSources } from "@t3tools/client-runtime/customLanguages";

let sources: Promise<LanguageSources> | undefined;

export function loadLanguageSources(): Promise<LanguageSources> {
  sources ??= Promise.all([
    import("./translations/en.json"),
    import("../../../mobile/src/i18n/translations/en.json"),
    import("../../../desktop/src/i18n/translations/en.json"),
  ]).then(([web, mobile, desktop]) => ({
    messages: web.default,
    mobileMessages: mobile.default,
    desktopMessages: desktop.default,
  }));
  return sources;
}
