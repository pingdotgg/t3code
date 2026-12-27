import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { defaultProfileSettings } from "@t3tools/contracts/profiles";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { ProfileSwitcher, useSidebarProfileScope } from "./ProfileSwitcher";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const profiles = ["default", "dev"].map((id) => ({
  id,
  name: id,
  description: "",
  icon: "",
  color: "",
  archived: false,
  createdAt: "",
  updatedAt: "",
  settings: defaultProfileSettings,
  projectIds: [id],
}));
function SidebarScope() {
  const scope = useSidebarProfileScope([local, remote]);
  return (
    <>
      <ProfileSwitcher environmentId={local} />
      <output>
        {JSON.stringify([
          scope.includes(local, "default"),
          scope.includes(local, "dev"),
          scope.includes(remote, "dev"),
        ])}
      </output>
    </>
  );
}

function seededSidebar(response: AsyncResult.AsyncResult<typeof profiles, Error>) {
  const registry = AtomRegistry.make({
    initialValues: [
      [
        serverEnvironment.listProfiles({ environmentId: local, input: {} }),
        response,
        { skipInitialRun: true },
      ],
      [
        serverEnvironment.listProfiles({ environmentId: remote, input: {} }),
        AsyncResult.success(profiles),
        { skipInitialRun: true },
      ],
    ],
  });
  return (
    <RegistryContext.Provider value={registry}>
      <SidebarScope />
    </RegistryContext.Provider>
  );
}

it("switches only the selected environment", async () => {
  await using screen = await render(seededSidebar(AsyncResult.success(profiles)));
  const trigger = screen.getByRole("combobox");
  await expect.element(screen.getByRole("status")).toHaveTextContent("[true,false,false]");
  await trigger.click();
  await page.getByRole("option", { name: "dev" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("[false,true,false]");
});

it("hides the selector until the profile list is available", async () => {
  await using screen = await render(seededSidebar(AsyncResult.initial(true)));
  await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
});

it("keeps other environment filters when the local RPC fails", async () => {
  await using screen = await render(
    seededSidebar(AsyncResult.failure(Cause.fail(new Error("offline")))),
  );
  await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("status")).toHaveTextContent("[true,true,false]");
});
