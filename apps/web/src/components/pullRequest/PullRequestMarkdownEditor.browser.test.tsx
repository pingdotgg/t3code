import { act, render, type Screen } from "../../../test/render";
import { AuthSourceControlWriteScope, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const permissions = vi.hoisted(() => ({
  allowed: new Set<string>(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const canWrite = (environmentId: string | null, scope: string) =>
    scope === AuthSourceControlWriteScope && permissions.allowed.has(environmentId ?? "");
  return {
    ...(await original()),
    readEnvironmentScope: canWrite,
    useEnvironmentScope: (environmentId, scope) =>
      useSyncExternalStore(
        (listener) => {
          permissions.listeners.add(listener);
          return () => permissions.listeners.delete(listener);
        },
        () => canWrite(environmentId, scope),
      ),
  };
});

vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestFilterOptions: (targets: ReadonlyArray<unknown>) => ({
    labels: [],
    authors:
      targets.length === 0
        ? []
        : [
            { login: "julius", name: "Julius", avatarUrl: null },
            { login: "theo", name: "Theo", avatarUrl: null },
          ],
    references:
      targets.length === 0
        ? []
        : [
            { reference: "#12", kind: "issue", number: 12, title: "Crash", state: "open" },
            { reference: "!12", kind: "change-request", number: 12, title: "Fix", state: "open" },
          ],
    error: null,
    isPending: false,
  }),
}));

vi.mock(import("../Sidebar"), () => ({ default: (() => null) as never }));

import { AppSidebarLayout } from "../AppSidebarLayout";
import { RightPanelSheet } from "../RightPanelSheet";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";

const secondary = EnvironmentId.make("secondary");
const onSave = vi.fn<(next: string) => void>();
const onCancel = vi.fn<() => void>();

function setup() {
  permissions.allowed.clear();
  permissions.listeners.clear();
  onSave.mockReset();
  onCancel.mockReset();
}

async function openEditor(options?: { value?: string; allowEmpty?: boolean }) {
  return render(
    <PullRequestMarkdownEditor
      value={options?.value ?? "Original description"}
      cwd="/repo"
      environmentId={secondary}
      completionScope={{
        environmentId: secondary,
        projectId: ProjectId.make("project"),
        support: { mentions: true, referenceSigils: ["#", "!"] },
      }}
      label="Pull request description"
      saving={false}
      allowEmpty={options?.allowEmpty ?? false}
      onSave={onSave}
      onCancel={onCancel}
    />,
  );
}

function button(screen: Screen, label: string) {
  const match = [...screen.container.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );
  expect(match, `button ${label}`).toBeDefined();
  return match!;
}

const clickSave = (screen: Screen) => act(async () => button(screen, "Save").click());

async function grant(allowed: boolean) {
  await act(async () => {
    if (allowed) permissions.allowed.add(secondary);
    else permissions.allowed.delete(secondary);
    permissions.listeners.forEach((listener) => listener());
  });
}

it("updates the draft direction as the prose changes", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "Review the changes." });
  const textarea = screen.container.querySelector("textarea")!;

  expect(getComputedStyle(textarea).direction).toBe("ltr");

  const hebrew = "Review בבקשה בדוק את התיקון לפני המיזוג.";
  await userEvent.fill(textarea, hebrew);
  expect(textarea.value).toBe(hebrew);
  expect(getComputedStyle(textarea).direction).toBe("rtl");

  const english = "Review the example `בבקשה בדוק את התיקון לפני המיזוג`.";
  await userEvent.fill(textarea, english);
  expect(textarea.value).toBe(english);
  expect(getComputedStyle(textarea).direction).toBe("ltr");
});

it("keeps an edited draft through revocation and saves it after access returns without remounting", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor();
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Keep these unsaved edits");

  await grant(false);
  expect(button(screen, "Save").disabled).toBe(true);
  expect(screen.container.querySelector("textarea")).toBe(textarea);

  await grant(true);
  await clickSave(screen);
  expect(onSave).toHaveBeenCalledExactlyOnceWith("Keep these unsaved edits");
});

it("completes @mentions and !references on Enter, and Escape closes the list until the next keystroke", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "" });
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.type(textarea, "Thanks @ju");
  await expect.element(page.getByRole("option", { name: /julius/ })).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(textarea.value).toBe("Thanks @julius ");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();

  await userEvent.type(textarea, "and @");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  await userEvent.type(textarea, "t");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();

  await userEvent.type(textarea, " fixes !1");
  await expect.element(page.getByRole("option", { name: /Fix/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(textarea.value).toBe("Thanks @julius and @t fixes !12 ");
  expect(onCancel).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
});

it.each(["ArrowUp", "ArrowDown"])(
  "keeps Shift+%s available for native selection while completing mentions",
  async (key) => {
    setup();
    permissions.allowed.add(secondary);
    await using screen = await openEditor({ value: "previous line\n\nnext line" });
    const textarea = screen.container.querySelector("textarea")!;
    await userEvent.click(textarea);
    const middle = "previous line\n".length;
    textarea.setSelectionRange(middle, middle);
    await userEvent.keyboard("@");
    const first = page.getByRole("option", { name: /julius/ });
    const second = page.getByRole("option", { name: /theo/ });
    await expect.element(first).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(second).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(first).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard(`{Shift>}{${key}}{/Shift}`);

    expect(textarea.selectionStart).toBeLessThan(textarea.selectionEnd);
    expect(textarea.value).toBe("previous line\n@\nnext line");
    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  },
);

it("Escape cancels the edit without closing the right panel sheet", async () => {
  setup();
  permissions.allowed.add(secondary);
  const onCloseSheet = vi.fn();
  function EditableComment() {
    const [editing, setEditing] = useState(true);
    if (!editing) return <p>Original description</p>;
    return (
      <PullRequestMarkdownEditor
        value="Original description"
        cwd="/repo"
        environmentId={secondary}
        completionScope={null}
        label="Pull request description"
        saving={false}
        onSave={onSave}
        onCancel={() => {
          onCancel();
          setEditing(false);
        }}
      />
    );
  }
  await using _screen = await render(
    <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
      <EditableComment />
    </RightPanelSheet>,
  );
  const textarea = page.getByRole("textbox", { name: "Pull request description" });
  await expect.element(textarea).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await expect.element(textarea).not.toBeInTheDocument();
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onCloseSheet).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onCloseSheet).toHaveBeenCalledTimes(1);
});

it("leaves IME Escape in the markdown editor to the composition", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await render(
    <AppSidebarLayout>
      <PullRequestMarkdownEditor
        value="Original description"
        cwd="/repo"
        environmentId={secondary}
        completionScope={null}
        label="Pull request description"
        saving={false}
        onSave={onSave}
        onCancel={onCancel}
      />
    </AppSidebarLayout>,
    { router: "/pull-requests" },
  );
  const textarea = screen.container.querySelector("textarea")!;
  await expect.element(textarea).toHaveFocus();

  for (const composing of [{ isComposing: false, keyCode: 229 }, { isComposing: true }]) {
    const label = JSON.stringify({ key: "Escape", ...composing });
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      ...composing,
      bubbles: true,
      cancelable: true,
    });
    await act(() => textarea.dispatchEvent(event));
    expect(screen.router?.state.location.pathname, label).toBe("/pull-requests");
    expect(event.defaultPrevented, label).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
    expect(textarea.value).toBe("Original description");
    await expect.element(textarea).toHaveFocus();
  }
});
