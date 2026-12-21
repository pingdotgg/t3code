import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { getMessages, initializeGT } from "gt-react-native/testing";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_LOCALE } from "../../i18n/locales";
import plTranslations from "../../i18n/translations/pl.json";
import { CloudDraftArchiveError } from "./cloud-draft-archive-error";

describe("CloudDraftArchiveError", () => {
  it("uses singular phrasing for one cloud environment and plural for multiple", () => {
    const single = new CloudDraftArchiveError({
      environmentCount: 1,
      hasAccountId: true,
      cause: new Error("disk full"),
    });
    const multiple = new CloudDraftArchiveError({
      environmentCount: 2,
      hasAccountId: true,
      cause: new Error("disk full"),
    });

    expect(single.message).toBe(
      "Could not preserve local drafts for 1 cloud environment before sign-out.",
    );
    expect(multiple.message).toBe(
      "Could not preserve local drafts for 2 cloud environments before sign-out.",
    );
  });

  it("uses singular phrasing in the Polish catalog for one cloud environment", async () => {
    initializeGT({
      defaultLocale: DEFAULT_LOCALE,
      locale: "pl",
      translations: { pl: plTranslations },
    });
    using _gt = { [Symbol.dispose]: () => initializeGT({ defaultLocale: DEFAULT_LOCALE }) };
    const resolve = await getMessages();

    const single = new CloudDraftArchiveError({
      environmentCount: 1,
      hasAccountId: true,
      cause: new Error("disk full"),
    });
    const multiple = new CloudDraftArchiveError({
      environmentCount: 2,
      hasAccountId: true,
      cause: new Error("disk full"),
    });

    expect(errorDisplayMessage(single, resolve)).toBe(
      "Nie udało się zachować lokalnych szkiców dla 1 środowiska chmurowego przed wylogowaniem.",
    );
    expect(errorDisplayMessage(multiple, resolve)).toBe(
      "Nie udało się zachować lokalnych szkiców dla 2 środowisk chmurowych przed wylogowaniem.",
    );
  });
});
