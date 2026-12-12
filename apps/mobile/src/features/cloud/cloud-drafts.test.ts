import { initializeGT } from "gt-react-native/testing";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../connection/runtime", () => ({
  connectionAtomRuntime: {
    fn: vi.fn(),
  },
}));

vi.mock("../../state/use-composer-drafts", () => ({
  archiveCloudComposerDrafts: vi.fn(),
}));

import plTranslations from "../../i18n/translations/pl.json";
import { CloudDraftArchiveError } from "./cloud-drafts";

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

  it("uses singular phrasing in the Polish catalog for one cloud environment", () => {
    initializeGT({ defaultLocale: "en", locale: "pl", translations: { pl: plTranslations } });
    using _gt = { [Symbol.dispose]: () => initializeGT() };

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
      "Nie udało się zachować lokalnych szkiców dla 1 środowiska chmurowego przed wylogowaniem.",
    );
    expect(multiple.message).toBe(
      "Nie udało się zachować lokalnych szkiców dla 2 środowisk chmurowych przed wylogowaniem.",
    );
  });
});
