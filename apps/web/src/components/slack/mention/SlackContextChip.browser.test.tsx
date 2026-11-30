import "~/index.css";

import { SlackChannelId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../../test/render";
import { TooltipProvider } from "~/components/ui/tooltip";
import { SlackContextChip } from "./SlackContextChip";

const record = {
  label: "#deploys",
  channelId: SlackChannelId.make("C0000000001"),
  permalink: "https://example.slack.com/archives/C0000000001",
};

it.each([
  { name: "a link", props: {}, role: "link" },
  { name: "a button", props: { onOpen: vi.fn() }, role: "button" },
] as const)("names the Slack kind on $name chip", async ({ props, role }) => {
  await using screen = await render(
    <TooltipProvider delay={0}>
      <SlackContextChip record={record} {...props} />
    </TooltipProvider>,
  );
  await expect
    .element(screen.getByRole(role, { name: "Slack, #deploys", exact: true }))
    .toBeVisible();
});
