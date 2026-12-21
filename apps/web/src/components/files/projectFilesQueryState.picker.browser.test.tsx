import "~/index.css";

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
import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { ProjectFilePicker } from "./ProjectFilePicker";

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

const manyFiles = Array.from({ length: 200 }, (_, index) => `src/file-${index}.ts`);

async function renderPickerDialog(registry: AtomRegistry.AtomRegistry, setOpen = vi.fn()) {
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <CommandDialog open>
        <CommandDialogPopup aria-label="Go to file">
          <ProjectFilePicker setOpen={setOpen} />
        </CommandDialogPopup>
      </CommandDialog>
    </RegistryContext.Provider>,
    { router: false },
  );
  await vi.waitFor(() => expect(searches.requested).toContain(""));
  return screen;
}

function mountedFileRows() {
  return document.querySelectorAll("[data-slot='command-item']").length;
}

function resetSearches() {
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

describe("useProjectFilePickerQuery", () => {
  it("ignores stale Enter/click while a narrower search loads and opens the highlighted result once it arrives", async () => {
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
    await vi.waitFor(() => expect(searches.requested).toContain("de"));

    await userEvent.keyboard("{Enter}");
    await screen.getByRole("option", { name: /alpha\.ts/ }).click();
    expect(openFile).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();

    await userEvent.keyboard("{ArrowDown}");

    registry.set(narrowedSingle, fileResults("src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(activeThreadRef, "src/delta.ts");
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  it("mounts only the file rows the dialog can show", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    await using _screen = await renderPickerDialog(registry);

    registry.set(initial, fileResults(...manyFiles));
    await expect.element(page.getByRole("option", { name: /file-7\.ts/ })).toBeInViewport();

    expect(mountedFileRows(), "mounted file rows of 200").toBeLessThan(60);
  });

  it("opens a highlighted file once after keyboard travel and scrolling it out of view", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const setOpen = vi.fn();
    await using _screen = await renderPickerDialog(registry, setOpen);
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    registry.set(initial, fileResults(...manyFiles));
    await expect.element(page.getByRole("option", { name: /file-0\.ts/ })).toBeVisible();
    for (let step = 0; step < 40; step += 1) await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /file-40\.ts/ }))
      .toHaveAttribute("data-active", "true");
    await expect.element(page.getByRole("option", { name: /file-40\.ts/ })).toBeInViewport();

    // Scrolling back to the top moves the highlighted row out of view without changing it.
    const highlighted = page.getByRole("option", { name: /file-40\.ts/ }).element();
    for (let scroller = highlighted.parentElement; scroller; scroller = scroller.parentElement) {
      if (scroller.scrollTop > 0) {
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
      }
    }
    await expect.element(page.getByRole("option", { name: /file-0\.ts/ })).toBeInViewport();

    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(openFile).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(activeThreadRef, "src/file-40.ts");
    expect(setOpen).toHaveBeenCalledExactlyOnceWith(false);
  });
});
