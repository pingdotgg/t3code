import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ServerConfig, ThreadId } from "@t3tools/contracts";
import { PANEL_WIDGET_DATA_METHOD } from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { createPortal } from "react-dom";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { render } from "../../../test/render";
import { PanelWidgetPage, PanelWidgets } from "./PanelWidgets";

const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make("thread-1"));

// Reports all it was given since it loaded, so a reload would show as a shorter list.
const html = `<p>Build</p><script>
  const seen = [];
  addEventListener("message", ({ data, source }) => {
    if (data?.method !== "${PANEL_WIDGET_DATA_METHOD}" || source !== parent) return;
    seen.push(data.params.data.n);
    parent.postMessage({ seen }, "*");
  });
</script>`;

function collectReports(view: Window = window) {
  const reports: Array<ReadonlyArray<number>> = [];
  const onMessage = ({ data }: MessageEvent) => {
    if (data?.seen) reports.push(data.seen);
  };
  view.addEventListener("message", onMessage);
  onTestFinished(() => view.removeEventListener("message", onMessage));
  return reports;
}

const widget = (json: string, source = html) => (
  <PanelWidgetPage html={source} title="Build" json={json} threadRef={threadRef} />
);

it("gives the running page new data without reloading it", async () => {
  const reports = collectReports();
  await using screen = await render(widget('{"n":1}'));
  await vi.waitFor(() => expect(reports.at(-1)?.at(-1)).toBe(1));
  const before = reports.at(-1) ?? [];
  await screen.rerender(widget('{"n":2}'));
  await vi.waitFor(() => {
    const latest = reports.at(-1) ?? [];
    expect(latest.slice(0, before.length)).toEqual(before);
    expect(latest.at(-1)).toBe(2);
  });
});

it("gives the page its first data while one of its images still loads", async () => {
  const reports = collectReports();
  const stalled = `${html}<img src="${window.location.origin}/__test-pending/chart.png">`;
  await using _screen = await render(widget('{"n":1}', stalled));
  await vi.waitFor(() => expect(reports.at(-1)).toEqual([1]));
});

it("posts from the window that shows the page when the thread is popped out", async () => {
  const popout = document.createElement("iframe");
  document.body.append(popout);
  onTestFinished(() => popout.remove());
  const view = popout.contentWindow;
  if (view === null) throw new Error("expected pop-out window");
  const reports = collectReports(view);
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={view}>{widget('{"n":1}')}</OwnerWindowContext>,
      view.document.body,
    ),
  );
  await vi.waitFor(() => expect(reports.at(-1)?.at(-1)).toBe(1));
});

// Every project has the same widget, but only project 1 of environment 1 has data for it.
function createRegistry(
  environments: ReadonlyArray<EnvironmentId>,
  projects: ReadonlyArray<ProjectId>,
) {
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value, { skipInitialRun: true });
  };
  const build = {
    id: "build",
    title: "Build",
    html: `<p>No data</p><script>addEventListener("message", ({ data }) => {
      if (data?.method === "${PANEL_WIDGET_DATA_METHOD}") document.querySelector("p").textContent = data.params.data;
    })</script>`,
    refresh: { type: "file", path: "status.json" },
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as const;
  const config = (panelWidgets: boolean) =>
    ({ environment: { capabilities: { panelWidgets } } }) as unknown as ServerConfig;
  const registry = AtomRegistry.make({
    initialValues: environments.flatMap((environmentId, environment) => [
      seed(
        environmentSession.initialConfigAtom(environmentId),
        AsyncResult.success(Option.some(config(environment < 2))),
      ),
      ...projects.flatMap((projectId, project) => [
        seed(
          serverEnvironment.panelWidgetsLive({ environmentId, input: { projectId } }),
          AsyncResult.success({ widgets: [build] }),
        ),
        seed(
          serverEnvironment.panelWidgetDataLive({
            environmentId,
            input: { projectId, id: build.id },
          }),
          AsyncResult.success(
            environment === 0 && project === 0
              ? ({ _tag: "data", json: '"Data of project 1"' } as const)
              : ({ _tag: "waiting", problem: "status.json does not exist yet." } as const),
          ),
        ),
      ]),
    ]),
  });
  for (const atom of atoms) registry.mount(atom);
  onTestFinished(() => registry.dispose());
  return registry;
}

it("never shows one project's data in another, nor any once the server turns widgets off", async () => {
  const environments = ["environment-1", "environment-2", "environment-off"].map((id) =>
    EnvironmentId.make(id),
  );
  const projects = ["project-1", "project-2"].map((id) => ProjectId.make(id));
  const registry = createRegistry(environments, projects);
  const panel = (environment: number, project: number) => (
    <RegistryContext value={registry}>
      <PanelWidgets
        threadRef={scopeThreadRef(environments[environment]!, ThreadId.make("thread-1"))}
        projectId={projects[project]!}
      />
    </RegistryContext>
  );
  await using screen = await render(panel(0, 0));
  // A click is what reaches into the sandboxed page; it waits for the text.
  const widgetPage = page.frameLocator(screen.getByTitle("Build"));
  await widgetPage.getByText("Data of project 1").click();
  await screen.rerender(panel(0, 1));
  await widgetPage.getByText("No data").click();
  await screen.rerender(panel(0, 0));
  await widgetPage.getByText("Data of project 1").click();
  await screen.rerender(panel(1, 0));
  await widgetPage.getByText("No data").click();

  await screen.rerender(panel(2, 0));
  await expect.element(screen.getByText("Widgets are turned off on this server.")).toBeVisible();
  await expect.element(screen.getByTitle("Build")).not.toBeInTheDocument();
});
