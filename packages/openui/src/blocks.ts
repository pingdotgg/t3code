/** The fence language an agent writes an OpenUI block under. */
export const HUB_OPENUI_FENCE = "openui-lang";

const FENCE_LANGUAGES = new Set([HUB_OPENUI_FENCE, "openui"]);

export const isOpenUiFenceLanguage = (language: string): boolean =>
  FENCE_LANGUAGES.has(language.trim().toLowerCase());
