import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ENVIRONMENT_ID } from "../../../test/fakeEnvironment";
import { bwsClient } from "../../state/server";
import { render } from "../../../test/render";
import { FeishuRelaySettings } from "./FeishuRelaySettings";

it("saves a BWS reference and refuses to send a pasted bearer value", async () => {
  const projectId = ProjectId.make("product");
  const provider = SecretProviderId.make("bws");
  const save = vi.fn();
  const empty = Atom.make(AsyncResult.success({ configured: true, keys: [] }));
  const match = Atom.make(
    AsyncResult.success({
      configured: true,
      keys: [
        {
          key: "PIPELINE_RELAY_TOKEN",
          reference: "bws://PIPELINE_RELAY_TOKEN",
          note: "Relay note",
        },
      ],
    }),
  );
  using _keys = vi
    .spyOn(bwsClient, "keys")
    .mockImplementation(({ input }) => (input.q === "PIPELINE_RELAY_TOKEN" ? match : empty));
  await using screen = await render(
    <FeishuRelaySettings
      environmentId={ENVIRONMENT_ID}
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
  await screen.getByRole("button", { name: "Change Relay token reference" }).click();
  const token = screen.getByRole("combobox", { name: "Relay token reference" });
  await userEvent.clear(token);
  await userEvent.type(token, "relay-token-value");
  await userEvent.click(screen.getByRole("button", { name: "Save relay settings" }));
  expect(save).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Use a bws:// key reference, such as bws://PIPELINE_RELAY_TOKEN.");

  await userEvent.clear(token);
  await userEvent.type(token, "bws://PIPELINE_RELAY_TOKEN");
  await screen.getByRole("option", { name: /PIPELINE_RELAY_TOKEN/ }).click();
  await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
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
