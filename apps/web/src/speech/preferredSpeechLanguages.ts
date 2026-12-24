// Desktop's `navigator.languages` starts with Chromium's own locale, so the OS's list leads.
export function preferredSpeechLanguages() {
  const bridge = window.desktopBridge;
  let system = bridge?.getPreferredSystemLanguages?.() ?? [];
  if (!system.length) {
    const locale = bridge?.getSystemLocale?.();
    if (locale) system = [locale];
  }
  return [...system, ...navigator.languages].map((tag) => tag.toLowerCase().split(/[-_]/)[0]!);
}
