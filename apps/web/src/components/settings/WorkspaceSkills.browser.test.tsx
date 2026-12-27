import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { defaultProfileSettings } from "@t3tools/contracts/profiles";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { WorkspaceSkillsView } from "./WorkspaceSkills";

const environmentId = EnvironmentId.make("local");
const profile = {
  id: "dev",
  name: "DevBot",
  description: "",
  icon: "",
  color: "",
  archived: false,
  createdAt: "",
  updatedAt: "",
  settings: defaultProfileSettings,
  projectIds: [],
};

it("lists installed skills with paths and profile access", async () => {
  const registry = AtomRegistry.make({
    initialValues: [
      [
        serverEnvironment.listProfiles({ environmentId, input: {} }),
        AsyncResult.success([{ ...profile, id: "default", name: "Default" }, profile]),
        { skipInitialRun: true },
      ],
    ],
  });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <WorkspaceSkillsView
        environmentId={environmentId}
        settings={{
          ...DEFAULT_SERVER_SETTINGS,
          skillProfileScopes: { deploy: ["dev"], gone: "global" },
        }}
        canEdit
        installed={{
          data: [
            { name: "Deploy", provider: "Claude", path: "/skills/deploy/SKILL.md" },
            { name: "review", provider: "Codex", path: "/skills/review/SKILL.md" },
          ],
          error: null,
          isPending: false,
        }}
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("DevBot", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Not installed")).toBeVisible();
  await expect.element(screen.getByText("All profiles")).toBeVisible();
  await screen.getByRole("button", { name: "Edit" }).first().click();
  await expect.element(screen.getByText("Claude · /skills/deploy/SKILL.md")).toBeVisible();
});
