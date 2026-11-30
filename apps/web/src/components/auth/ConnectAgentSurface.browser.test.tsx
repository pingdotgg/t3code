import { GTProvider, getTranslationsSnapshot } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { McpConsent, type McpApprovalTransport } from "./ConnectAgentSurface";

const transportFor = (redirectHost: string): McpApprovalTransport => ({
  load: async () => ({
    kind: "ok",
    value: {
      clientName: "Review",
      redirectHost,
      environmentHost: "dev.example.org",
    },
  }),
  decide: async () => {
    throw new Error("The consent decision is outside this rendering test.");
  },
});

it("keeps structured translations distinct when the recipient changes", async () => {
  const translations = await getTranslationsSnapshot("tr");
  const consent = (redirectHost: string) => (
    <GTProvider locale="tr" translations={translations}>
      <McpConsent authorization={{} as never} transport={transportFor(redirectHost)} />
    </GTProvider>
  );
  await using screen = await render(consent("localhost:5711"));

  const recipient = screen.getByText("Erişimi alan", { exact: true }).element().nextElementSibling;
  expect(recipient?.textContent).toContain("bu sayfayı açan bilgisayarda");
  await screen.rerender(consent("review.example.org"));

  await expect
    .poll(() => recipient?.textContent)
    .toContain("çalıştıran herkes bu erişime sahip olur");
  expect(recipient?.textContent).not.toContain("bu sayfayı açan bilgisayarda");
});
