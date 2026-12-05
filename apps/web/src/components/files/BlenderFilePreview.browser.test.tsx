import {
  BlenderJobId,
  EnvironmentId,
  ThreadId,
  type BlenderJob,
  type BlenderSceneFile,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const environmentId = EnvironmentId.make("blender-env");
const threadId = ThreadId.make("blender-thread");

const state = vi.hoisted(() => ({
  enabled: false,
  canWriteSettings: true,
  sceneFile: null as BlenderSceneFile | null,
  jobs: [] as ReadonlyArray<BlenderJob>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    label: "forge",
    serverConfig: { settings: { blender: { enabled: state.enabled, executablePath: "" } } },
  })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.canWriteSettings) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const command = (name: string) => ({
    label: name,
    permissionAtom: () => Atom.make(true),
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      blenderSceneFile: (() => "scene-file") as never,
      blenderJobs: (() => "jobs") as never,
      blenderOpenScene: command("open") as never,
      blenderRenderScene: command("render") as never,
      blenderCancelJob: command("cancel") as never,
      updateSettings: command("settings") as never,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => {
    const data = atom === "scene-file" ? state.sceneFile : atom === "jobs" ? state.jobs : null;
    return { data, error: null, isSuccess: data !== null, refresh: () => undefined };
  }) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) => async (value: unknown) => {
    state.calls.push({ command: command.label, value });
    return command.label === "open"
      ? AsyncResult.success(state.jobs[0])
      : AsyncResult.success(undefined);
  }) as never,
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: ((_environmentId: unknown, resource: { jobId?: string; revision?: number }) =>
    resource?.jobId !== undefined
      ? { _tag: "Success", url: `/signed/${resource.jobId}/${resource.revision}.glb` }
      : { _tag: "Loading" }) as never,
}));
vi.mock(import("./ModelViewer"), () => ({
  default: ((props: { readonly src: string }) => (
    <div data-testid="model-viewer" data-src={props.src} />
  )) as never,
}));

import { BlenderFilePreview } from "./BlenderFilePreview";

const job = (patch: Partial<BlenderJob>): BlenderJob => ({
  id: BlenderJobId.make("job-1"),
  threadId,
  sequence: 1,
  input: "scenes/shelf_unit.blend",
  outputs: ["render"],
  createdAt: 0,
  status: "queued",
  ...patch,
});

// The dock floats over the bottom of the preview, which needs a real height to sit on screen.
const preview = () => (
  <div className="flex h-[600px] w-[900px] flex-col">
    <BlenderFilePreview
      environmentId={environmentId}
      threadRef={{ environmentId, threadId }}
      path="scenes/shelf_unit.blend"
      name="shelf_unit.blend"
      draft={false}
      workspaceMutationId={null}
      actionsTarget={undefined}
    />
  </div>
);

describe("BlenderFilePreview", () => {
  it("offers to turn previews on, and links to Settings → Labs, while Blender is off", async () => {
    state.enabled = false;
    state.canWriteSettings = true;
    state.sceneFile = { bytes: 19_300_000, thumbnail: false };
    state.calls = [];
    await using _screen = await render(preview());

    await expect.element(page.getByText("Blender previews are off on forge")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Settings → Labs" }))
      .toHaveAttribute("href", "/settings/labs#blender");
    await userEvent.click(page.getByRole("button", { name: "Enable Blender previews" }));
    expect(state.calls).toEqual([
      {
        command: "settings",
        value: { environmentId, input: { patch: { blender: { enabled: true } } } },
      },
    ]);
  });

  it("keeps Enable Blender previews off for a connection that cannot change settings", async () => {
    state.enabled = false;
    state.canWriteSettings = false;
    await using _screen = await render(preview());
    await expect
      .element(page.getByRole("button", { name: "Enable Blender previews" }))
      .toBeDisabled();
  });

  it("exports on open but renders the camera only when asked", async () => {
    state.enabled = true;
    state.jobs = [];
    state.calls = [];
    await using _screen = await render(preview());

    await expect.element(page.getByText("Exporting from Blender…")).toBeVisible();
    await vi.waitFor(() => expect(state.calls.map((call) => call.command)).toEqual(["open"]));
    await userEvent.click(page.getByRole("button", { name: "Camera Render" }));
    await expect
      .element(page.getByText("Render the scene's active camera with its own render engine."))
      .toBeVisible();
    expect(state.calls.map((call) => call.command)).toEqual(["open"]);
    await userEvent.click(page.getByRole("button", { name: "Render", exact: true }));
    expect(state.calls.at(-1)).toEqual({
      command: "render",
      value: { environmentId, input: { threadId, path: "scenes/shelf_unit.blend" } },
    });
  });

  it("shows a running render's progress with Cancel, and a scene without a camera", async () => {
    state.enabled = true;
    state.jobs = [job({ status: "running", startedAt: 0, progress: 0.62 })];
    state.calls = [];
    await using screen = await render(preview());

    await userEvent.click(page.getByRole("button", { name: "Camera Render" }));
    await expect
      .element(page.getByRole("progressbar", { name: "Render progress" }))
      .toHaveAttribute("aria-valuenow", "62");
    await expect.element(page.getByRole("button", { name: "Send render to chat" })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    expect(state.calls.at(-1)).toEqual({
      command: "cancel",
      value: { environmentId, input: { threadId, jobId: "job-1" } },
    });

    state.jobs = [
      job({
        status: "failed",
        failure: { reason: "no-camera", message: "The scene has no active camera." },
      }),
    ];
    await screen.rerender(preview());
    await expect
      .element(
        page.getByText("This scene has no active camera. Set one in Blender, then render again."),
      )
      .toBeVisible();
  });

  it("loads each preview revision an agent's running script publishes", async () => {
    state.enabled = true;
    const edit = (revision: number) =>
      job({
        id: BlenderJobId.make("job-edit"),
        outputs: ["preview"],
        status: "running",
        result: { preview: { bytes: 16, current: true, revision } },
      });
    state.jobs = [edit(1)];
    await using screen = await render(preview());

    await expect
      .element(page.getByTestId("model-viewer"))
      .toHaveAttribute("data-src", "/signed/job-edit/1.glb");
    state.jobs = [edit(2)];
    await screen.rerender(preview());
    await expect
      .element(page.getByTestId("model-viewer"))
      .toHaveAttribute("data-src", "/signed/job-edit/2.glb");
  });
});
