import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FeishuRelaySettings } from "./FeishuRelaySettings";

it("saves a BWS reference and refuses to send a pasted bearer value", async () => {
  const projectId = ProjectId.make("product");
  const provider = SecretProviderId.make("bws");
  const save = vi.fn();
  await using screen = await render(
    <FeishuRelaySettings
      config={{
        relayUrl: "https://relay.example.test",
        relayToken: { provider, reference: "bws://PIPELINE_RELAY_TOKEN" },
        projectId,
        autoReadOnlyReply: true,
        notifyOnNeedsYou: false,
        replyInThread: true,
      }}
      projects={[{ id: projectId, title: "Product workspace" }]}
      providers={[{ id: provider, label: "Bitwarden" }]}
      onSave={save}
      onTest={() => {}}
      busy={false}
    />,
  );
  const token = screen.getByRole("textbox", { name: "Relay token reference" });
  await userEvent.clear(token);
  await userEvent.type(token, "relay-token-value");
  await userEvent.click(screen.getByRole("button", { name: "Save relay settings" }));
  expect(save).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Use a bws:// key reference, such as bws://PIPELINE_RELAY_TOKEN.");

  await userEvent.clear(token);
  await userEvent.type(token, "bws://PIPELINE_RELAY_TOKEN");
  await userEvent.click(screen.getByRole("switch", { name: "Reply in Feishu Topics" }));
  await userEvent.click(screen.getByRole("button", { name: "Save relay settings" }));
  expect(save).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      projectId,
      relayToken: { provider, reference: "bws://PIPELINE_RELAY_TOKEN" },
      replyInThread: false,
    }),
  );
});
