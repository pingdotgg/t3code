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
  const consent = (redirectHost: string) => (
    <McpConsent authorization={{} as never} transport={transportFor(redirectHost)} />
  );
  await using screen = await render(consent("localhost:5711"), { locale: "tr" });

  const recipient = () =>
    screen.getByText("Erişimi alan", { exact: true }).element().nextElementSibling?.textContent ??
    "";
  await expect.poll(recipient).toContain("localhost:5711");
  const local = recipient().replace("localhost:5711", "");
  await screen.rerender(consent("review.example.org"));

  await expect.poll(recipient).toContain("review.example.org");
  expect(recipient().replace("review.example.org", "")).not.toBe(local);
});
