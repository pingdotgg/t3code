import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type ProjectSearchEntriesResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const searches = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
}));

const primaryEnvironmentId = EnvironmentId.make("primary");
const activeThreadRef = {
  environmentId: primaryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
} as const;

vi.mock(import("../../hooks/useActiveProjectTarget"), () => ({
  useActiveProjectTarget: () => ({
    environmentId: primaryEnvironmentId,
    cwd: "/repo",
    projectName: "demo-app",
    threadRef: activeThreadRef,
  }),
}));
vi.mock(import("../../state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ((target: { input: { query: string } }) => {
        searches.requested.push(target.input.query);
        return searches.atoms.get(target.input.query);
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { ProjectFaviconPickerDialog } from "../settings/ProjectFaviconPickerDialog";
import { ProjectFilePicker } from "./ProjectFilePicker";
import { useProjectFilePickerQuery } from "./projectFilesQueryState";

function searchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.atoms.set(query, atom);
  return atom;
}

function fileResults(...paths: ReadonlyArray<string>) {
  return AsyncResult.success({
    entries: paths.map((path) => ({ path, kind: "file" as const })),
    truncated: false,
  });
}

function resetSearches() {
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

function Picker({ query }: { query: string }) {
  const { entries, matchedQuery } = useProjectFilePickerQuery(
    EnvironmentId.make("primary"),
    "/repo",
    query,
    20,
  );
  const paths = entries.length === 0 ? "none" : entries.map((entry) => entry.path).join(",");
  return <span>{`${matchedQuery}:${paths}`}</span>;
}

describe("useProjectFilePickerQuery", () => {
  it("keeps the shown files while a narrower search is pending", async () => {
    searches.atoms.clear();
    searches.requested.length = 0;
    const registry = AtomRegistry.make();
    const first = searchAtom("app");
    const narrower = searchAtom("appv");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <Picker query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("app"), { router: false });
    await vi.waitFor(() => expect(searches.requested).toContain("app"));
    registry.set(
      first,
      AsyncResult.success({
        entries: [
          { path: "src/app.ts", kind: "file" },
          { path: "src/appView.tsx", kind: "file" },
        ],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    await screen.rerender(ui("appv"));
    await vi.waitFor(() => expect(searches.requested).toContain("appv"));
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    registry.set(
      narrower,
      AsyncResult.success({
        entries: [{ path: "src/appView.tsx", kind: "file" }],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("appv:src/appView.tsx")).toBeInTheDocument();
  });

  it("opens the highlighted file on Enter after navigating while a narrower search loads", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const narrowedMulti = searchAtom("d");
    const narrowedSingle = searchAtom("de");
    const setOpen = vi.fn();

    // Isolated picker test; no router navigation is exercised.
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectFilePicker setOpen={setOpen} />
      </RegistryContext.Provider>,
      { router: false },
    );
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await vi.waitFor(() => expect(searches.requested).toContain(""));
    registry.set(initial, fileResults("src/alpha.ts", "src/beta.ts", "src/gamma.ts"));
    await expect.element(screen.getByRole("option", { name: /beta\.ts/ })).toBeVisible();

    const search = screen.getByPlaceholder("Search files…");
    await userEvent.type(search, "d");
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(searches.requested).toContain("d"));

    registry.set(narrowedMulti, fileResults("src/alpha.ts", "src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.type(search, "e");
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(searches.requested).toContain("de"));

    registry.set(narrowedSingle, fileResults("src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledWith(activeThreadRef, "src/delta.ts");
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  it("marks kept rows as stale while a search is pending and opens the answer once it arrives", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const readme = searchAtom("readme");
    const setOpen = vi.fn();

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectFilePicker setOpen={setOpen} />
      </RegistryContext.Provider>,
      { router: false },
    );
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await vi.waitFor(() => expect(searches.requested).toContain(""));
    registry.set(initial, fileResults("src/approved.ts", "README.md"));
    const stale = screen.getByRole("option", { name: /approved\.ts/ });
    await expect.element(stale).toHaveAttribute("data-active", "true");
    await expect.element(screen.getByText("Open file")).toBeVisible();

    await userEvent.type(screen.getByPlaceholder("Search files…"), "readme");
    await vi.waitFor(() => expect(searches.requested).toContain("readme"));

    await expect.element(screen.getByText("Searching workspace files…")).toBeVisible();
    await expect.element(stale).not.toHaveAttribute("data-active");
    await expect.element(screen.getByText("Open file")).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await stale.click();
    expect(openFile).not.toHaveBeenCalled();

    registry.set(readme, fileResults("README.md"));
    const answer = screen.getByRole("option", { name: /README\.md/ });
    await expect.element(answer).toHaveAttribute("data-active", "true");
    await expect.element(screen.getByText("Searching workspace files…")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Open file")).toBeVisible();

    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(activeThreadRef, "README.md");
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  it("selects the highlighted icon on Enter after navigating while a narrower search loads", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const narrowed = searchAtom("logo");
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();

    // Isolated picker dialog test; no router navigation is exercised.
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectFaviconPickerDialog
          cwd="/repo"
          environmentId={primaryEnvironmentId}
          onOpenChange={onOpenChange}
          onSelect={onSelect}
          open
          projectName="demo-app"
        />
      </RegistryContext.Provider>,
      { router: false },
    );

    await vi.waitFor(() => expect(searches.requested).toContain(""));
    registry.set(initial, fileResults("public/avatar.png", "public/banner.png"));
    await expect.element(page.getByRole("option", { name: /banner\.png/ })).toBeVisible();

    const search = page.getByPlaceholder("Search image files…");
    await userEvent.type(search, "logo");
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(searches.requested).toContain("logo"));

    registry.set(narrowed, fileResults("public/logo.png"));
    await expect
      .element(page.getByRole("option", { name: /logo\.png/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith("public/logo.png");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
