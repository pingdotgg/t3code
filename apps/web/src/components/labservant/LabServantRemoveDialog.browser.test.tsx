import { EnvironmentId, type LabServantEnvironment } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("laptop");
const state = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Record<string, unknown>>,
  act: null as unknown as (...input: ReadonlyArray<unknown>) => Promise<unknown>,
  afterJob: null as unknown as (...input: ReadonlyArray<unknown>) => void,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.act) as never,
}));
vi.mock(import("./labservantNotifications"), () => ({
  afterLabServantJob: ((...input: ReadonlyArray<unknown>) => state.afterJob(...input)) as never,
}));

import { LabServantRemoveDialog } from "./LabServantDialogs";
import { LabServantDialogs } from "./environment/LabServantDialogs";

const ghent: LabServantEnvironment = {
  id: "env-ghent",
  name: "labservant.ghent",
  path: "/work/envs/labservant.ghent",
  client: "acme",
  status: "ready",
  createdAt: "2026-11-01T10:00:00.000Z",
  linked: false,
  siteUrl: null,
  database: "lsm_labservant_ghent_0123456789",
  testDatabase: "lsm_labservant_ghent_0123456789_test",
  otherOwnedDatabases: [],
  cloneProfile: "development",
  pinned: false,
  notes: "",
};

const project = {
  environmentId,
  id: "project-ghent",
  title: "labservant.ghent",
  workspaceRoot: "/work/envs/labservant.ghent",
  archivedAt: null,
};

function setup(projects: ReadonlyArray<Record<string, unknown>>) {
  state.projects = projects;
  state.act = vi.fn(async () =>
    AsyncResult.success({
      _tag: "job",
      job: { id: "job-remove", target: ghent.id, status: "queued" },
    }),
  );
  state.afterJob = vi.fn();
  return vi.fn();
}

describe("LabServantRemoveDialog", () => {
  it("removes only once the exact name is typed, and keeps the project by default", async () => {
    const onClose = setup([project]);
    await using _screen = await render(
      <LabServantRemoveDialog
        environmentId={environmentId}
        environment={ghent}
        onClose={onClose}
      />,
    );

    const remove = page.getByRole("button", { name: "Remove environment" });
    const name = page.getByRole("textbox", { name: "Environment name" });
    await expect.element(remove).toBeDisabled();
    await userEvent.fill(name, "ghent");
    await expect.element(remove).toBeDisabled();
    await userEvent.fill(name, "labservant.Ghent");
    await expect.element(remove).toBeDisabled();
    await userEvent.fill(name, "labservant.ghent");
    await expect.element(remove).toBeEnabled();
    await expect.element(page.getByRole("radio", { name: /Keep project/ })).toBeChecked();

    await userEvent.click(remove);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(state.act).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "environment.remove",
        environmentId: "env-ghent",
        confirm: "labservant.ghent",
      },
    });
    expect(state.afterJob).not.toHaveBeenCalled();
  });

  it("archives the environment's project once the removal job finishes", async () => {
    const onClose = setup([project]);
    await using _screen = await render(
      <LabServantRemoveDialog
        environmentId={environmentId}
        environment={ghent}
        onClose={onClose}
      />,
    );

    await userEvent.click(page.getByRole("radio", { name: /Archive project/ }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Environment name" }),
      "labservant.ghent",
    );
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(state.afterJob).toHaveBeenCalledWith(environmentId, "job-remove", {
      kind: "archive-project",
      projectId: "project-ghent",
    });
  });

  it("offers no project choice when no project is open on the checkout", async () => {
    const onClose = setup([]);
    await using _screen = await render(
      <LabServantRemoveDialog
        environmentId={environmentId}
        environment={ghent}
        onClose={onClose}
      />,
    );

    await expect.element(page.getByRole("button", { name: "Remove environment" })).toBeVisible();
    expect(page.getByRole("radio").query()).toBeNull();
  });

  it("opens the Keep/Archive choice from the panel's Remove…", async () => {
    const onClose = setup([project]);
    const act = vi.fn();
    await using _screen = await render(
      <LabServantDialogs
        environmentId={environmentId}
        view={{
          target: ghent.id,
          environment: ghent,
          path: ghent.path,
          siteUrl: ghent.siteUrl,
          ready: true,
          git: undefined,
          health: undefined,
          activeJob: null,
          lastJob: null,
        }}
        dialog={{ kind: "remove" }}
        onClose={onClose}
        act={act}
      />,
    );

    await expect.element(page.getByRole("radio", { name: /Keep project/ })).toBeChecked();
    await userEvent.click(page.getByRole("radio", { name: /Archive project/ }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Environment name" }),
      "labservant.ghent",
    );
    await userEvent.click(page.getByRole("button", { name: "Remove environment" }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(state.act).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "environment.remove",
        environmentId: "env-ghent",
        confirm: "labservant.ghent",
      },
    });
    expect(state.afterJob).toHaveBeenCalledWith(environmentId, "job-remove", {
      kind: "archive-project",
      projectId: "project-ghent",
    });
  });
});
