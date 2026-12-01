import { getTranslationsSnapshot, msg } from "gt-react";
import { expect, it } from "vite-plus/test";

import { getActiveLocale, m, setActiveLocale } from "./messages";

it("formats quota remaining and time remaining separately in the active language", async () => {
  const previousLocale = getActiveLocale();
  const remaining = msg("{remaining}% left · {timeLeft}% of the window left");
  const values = { remaining: 25, timeLeft: 70 };

  await getTranslationsSnapshot("tr");
  try {
    setActiveLocale("tr");
    expect(m(remaining, values)).toBe("Kalan kota %25 · Kalan süre %70");
    setActiveLocale("en");
    expect(m(remaining, values)).toBe("25% left · 70% of the window left");
  } finally {
    setActiveLocale(previousLocale);
  }
});

it("keeps untranslated ICU strings readable while the Turkish catalog is active", async () => {
  const previousLocale = getActiveLocale();
  await getTranslationsSnapshot("tr");
  try {
    setActiveLocale("tr");
    const missing = "{count, plural, one {# unlisted item} other {# unlisted items}}";
    expect(m(missing, { count: 1 })).toBe("1 unlisted item");
    expect(m(missing, { count: 2 })).toBe("2 unlisted items");
  } finally {
    setActiveLocale(previousLocale);
  }
});

it("resolves marked messages with their captured variables and preserves absent messages", async () => {
  const previousLocale = getActiveLocale();
  await getTranslationsSnapshot("tr");
  try {
    setActiveLocale("tr");
    const remaining = msg("{remaining}% left · {timeLeft}% of the window left", {
      remaining: 25,
      timeLeft: 70,
    });
    expect(m(remaining)).toBe("Kalan kota %25 · Kalan süre %70");
    expect(m(null)).toBeNull();
    expect(m(undefined)).toBeUndefined();
  } finally {
    setActiveLocale(previousLocale);
  }
});
