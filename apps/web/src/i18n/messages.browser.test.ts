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
