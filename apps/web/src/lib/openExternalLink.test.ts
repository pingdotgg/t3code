import { expect, it, vi } from "vite-plus/test";

import { toastManager } from "~/components/ui/toast";

import { openExternalLink } from "./openExternalLink";

const openExternal = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>());
vi.mock(import("~/localApi"), () => ({
  readLocalApi: (() => ({ shell: { openExternal } })) as never,
}));

it("says so when the browser blocks the link", async () => {
  using add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  openExternal.mockResolvedValueOnce(undefined);
  openExternalLink("https://example.com/opened");
  openExternal.mockRejectedValueOnce(new Error("Unable to open link."));
  openExternalLink("https://example.com/blocked");

  await vi.waitFor(() =>
    expect(add).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not open the link",
      description: "Unable to open link.",
    }),
  );
});
