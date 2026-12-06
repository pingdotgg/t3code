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
  useAssetUrlCreator: (() => async (resource: { jobId?: string; output?: string }) => ({
    url: `/signed/${resource.jobId}/${resource.output === "animation" ? "animation.mp4" : "render.png"}`,
  })) as never,
  useAssetUrlState: ((
    _environmentId: unknown,
    resource: { jobId?: string; output?: string; revision?: number } | null,
  ) =>
    resource?.jobId !== undefined
      ? {
          _tag: "Success",
          url:
            resource.output === "preview"
              ? `/signed/${resource.jobId}/${resource.revision}.glb`
              : `/signed/${resource.jobId}/${resource.output === "animation" ? "animation.mp4" : "render.png"}`,
        }
      : { _tag: "Loading" }) as never,
}));
vi.mock(import("./ModelViewer"), () => ({
  default: ((props: {
    readonly src: string;
    readonly dockLead?: (compact: boolean) => unknown;
    readonly hideDock?: boolean;
    readonly overlay?: unknown;
  }) => (
    <div data-testid="model-viewer" data-src={props.src}>
      {props.overlay as never}
      {props.hideDock ? null : (props.dockLead?.(false) as never)}
    </div>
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
const preview = (
  onAttachFile?: (
    readFile: () => Promise<File>,
    options?: { readonly send?: boolean },
  ) => Promise<void>,
) => (
  <div className="flex h-[600px] w-[900px] flex-col">
    <BlenderFilePreview
      environmentId={environmentId}
      threadRef={{ environmentId, threadId }}
      path="scenes/shelf_unit.blend"
      name="shelf_unit.blend"
      draft={false}
      workspaceMutationId={null}
      actionsTarget={undefined}
      onAttachFile={onAttachFile}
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

  it("exports on open and auto-renders when switching to Camera Render", async () => {
    state.enabled = true;
    state.jobs = [];
    state.calls = [];
    await using _screen = await render(preview());

    await expect.element(page.getByText("Exporting from Blender…")).toBeVisible();
    await vi.waitFor(() => expect(state.calls.map((call) => call.command)).toEqual(["open"]));
    await userEvent.click(page.getByRole("button", { name: "Camera Render" }));
    expect(state.calls.at(-1)).toEqual({
      command: "render",
      value: {
        environmentId,
        input: { threadId, path: "scenes/shelf_unit.blend", output: "render" },
      },
    });
  });

  it("offers Still and Animation renders for animated scenes, enforces the 1000-frame cap, and sends plain attachments", async () => {
    state.enabled = true;
    state.jobs = [
      job({
        id: BlenderJobId.make("job-preview"),
        outputs: ["preview"],
        status: "succeeded",
        result: {
          preview: { bytes: 16, current: true, revision: 1 },
          scene: {
            objectCount: 4,
            renderEngine: "CYCLES",
            animation: { frameStart: 1, frameEnd: 48, fps: 24, frameCount: 48 },
          },
        },
      }),
    ];
    state.calls = [];
    const attached: Array<{ file: File; send: boolean | undefined }> = [];
    const onAttachFile = vi.fn(
      async (readFile: () => Promise<File>, options?: { readonly send?: boolean }) => {
        attached.push({ file: await readFile(), send: options?.send });
      },
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), { status: 200 }),
      );
    try {
      await using screen = await render(preview(onAttachFile));
      const modeButton = page.getByRole("button", { name: "Camera Render" });
      await userEvent.click(modeButton);
      // Animated scenes automatically enter Animation mode and start rendering.
      await expect
        .element(page.getByRole("button", { name: "Animation" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect
        .element(page.getByText("Render a 48-frame animation (24 fps) through the scene camera."))
        .toBeVisible();
      expect(state.calls.at(-1)).toEqual({
        command: "render",
        value: {
          environmentId,
          input: { threadId, path: "scenes/shelf_unit.blend", output: "animation" },
        },
      });
      const modeLeftInRender = modeButton.element().getBoundingClientRect().left;
      await userEvent.click(page.getByRole("button", { name: "Still" }));
      expect(state.calls.at(-1)).toEqual({
        command: "render",
        value: {
          environmentId,
          input: { threadId, path: "scenes/shelf_unit.blend", output: "render" },
        },
      });
      // Switching Still <-> Animation keeps the Viewport/Camera Render switch stationary.
      expect(modeButton.element().getBoundingClientRect().left).toBe(modeLeftInRender);
      await userEvent.click(page.getByRole("button", { name: "Animation" }));

      state.jobs = [
        job({
          id: BlenderJobId.make("job-anim"),
          sequence: 2,
          outputs: ["animation"],
          status: "succeeded",
          result: {
            animation: { bytes: 1024, frames: 48, fps: 24 },
            scene: {
              objectCount: 4,
              renderEngine: "CYCLES",
              animation: { frameStart: 1, frameEnd: 48, fps: 24, frameCount: 48 },
            },
          },
        }),
        ...state.jobs,
      ];
      await screen.rerender(preview(onAttachFile));
      await expect.element(page.getByRole("slider", { name: "Animation timeline" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Loop animation" }))
        .toHaveAttribute("aria-pressed", "true");
      const sendAnimation = page.getByRole("button", { name: "Send animation to chat" });
      await expect.element(sendAnimation).toBeEnabled();
      await userEvent.click(sendAnimation);
      await vi.waitFor(() => expect(attached).toHaveLength(1));
      expect(attached[0]?.send).toBe(true);
      expect(attached[0]?.file.name).toBe("camera-animation-shelf_unit.mp4");
      expect(attached[0]?.file.type).toBe("video/mp4");

      // Scenes over 1000 frames explain the cap, disable Render, and do not auto-render.
      state.jobs = [
        job({
          id: BlenderJobId.make("job-preview-big"),
          sequence: 3,
          outputs: ["preview"],
          status: "succeeded",
          result: {
            preview: { bytes: 16, current: true, revision: 1 },
            scene: {
              objectCount: 4,
              renderEngine: "CYCLES",
              animation: { frameStart: 1, frameEnd: 1200, fps: 24, frameCount: 1200 },
            },
          },
        }),
      ];
      await screen.rerender(preview(onAttachFile));
      const callsBeforeCapSwitch = state.calls.length;
      await userEvent.click(page.getByRole("button", { name: "Still" }));
      await userEvent.click(page.getByRole("button", { name: "Animation" }));
      expect(
        state.calls
          .slice(callsBeforeCapSwitch)
          .filter(
            (call) =>
              call.command === "render" &&
              (call.value as { input?: { output?: string } }).input?.output === "animation",
          ),
      ).toEqual([]);
      await expect
        .element(
          page.getByText(
            "This animation has 1200 frames, which exceeds the 1000-frame preview limit.",
          ),
        )
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Render", exact: true }))
        .toBeDisabled();
    } finally {
      fetchSpy.mockRestore();
    }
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
