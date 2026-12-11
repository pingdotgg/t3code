import { EnvironmentId } from "@t3tools/contracts";
import { LayersIcon } from "lucide-react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PullRequestFiltersMenu } from "./PullRequestListFilters";

const SERVER = EnvironmentId.make("server-a");

it.each([
  { servers: [SERVER], badge: null },
  { servers: [SERVER, EnvironmentId.make("server-b")], badge: "1" },
])("a selected server among $servers.length shows badge $badge", async ({ servers, badge }) => {
  await using screen = await render(
    <PullRequestFiltersMenu
      state="open"
      stateOptions={[]}
      onState={() => {}}
      involvement="all"
      involvementOptions={[]}
      onInvolvement={() => {}}
      filters={{}}
      onFilters={() => {}}
      optionScope={[]}
      host={undefined}
      hostOptions={[]}
      onHost={() => {}}
      server={SERVER}
      serverOptions={[
        { value: "", label: "All servers", Icon: LayersIcon },
        ...servers.map((value) => ({ value, label: value, Icon: LayersIcon })),
      ]}
      onServer={() => {}}
      projects={[]}
      projectId={undefined}
      projectEnvironmentId={undefined}
      unavailable={new Map()}
      onProject={() => {}}
    />,
  );
  const trigger = screen.getByRole("button", { name: /Filters/ });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().textContent).toBe(badge === null ? "Filters" : `Filters${badge}`);
});
