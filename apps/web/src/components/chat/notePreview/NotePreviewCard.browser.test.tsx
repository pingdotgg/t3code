import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  __setClientSettingsForTests,
  getClientSettings,
  persistClientSettingsPatch,
} from "~/hooks/useSettings";
import { SUPPORTED_LOCALES } from "~/i18n/locales";
import "~/index.css";

import { act, fakeTimers, render } from "../../../../test/render";
import { NotePreviewCard, NotePreviewHoverCard } from "./NotePreviewCard";
import type { NotePreviewData } from "./notePreviewData";

const TITLE = "Tighten the release checklist";
const BODY = `# ${TITLE}\n\nCheck **upgrade logs** before tagging.\n\n- Keep [the draft](https://example.com/draft) private.`;
const EXCERPT = "Check upgrade logs before tagging. Keep the draft private.";
const REPOSITORY = "acme/widgets";
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";
const UNREADABLE_IMAGE = "data:image/png,unreadable";
const NOTE = {
  key: "release-notes",
  title: TITLE,
  state: { category: "open", name: "In progress" },
  repository: REPOSITORY,
  body: BODY,
  truncated: false,
  images: [],
  sentAt: null,
} satisfies NotePreviewData;

const holdNativeImageEvents = () => {
  const container = document.createElement("div");
  const hold = (event: Event) => {
    if (event.isTrusted) event.stopPropagation();
  };
  container.addEventListener("load", hold, true);
  container.addEventListener("error", hold, true);
  return container;
};

it("shows the note title, state glyph and name, repository, plain body, images and send time", async () => {
  using _clock = fakeTimers({ now: new Date(2026, 10, 23, 15, 0) });
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  try {
    await using screen = await render(
      <NotePreviewCard
        note={{
          ...NOTE,
          sentAt: new Date(2026, 10, 23, 13, 7).toISOString(),
          images: [{ id: "diagram", name: "release-diagram.gif", previewUrl: PIXEL }],
        }}
      />,
    );

    const title = screen.getByText(TITLE, { exact: true });
    await expect.element(title).toHaveClass("line-clamp-2");
    expect(title.element().parentElement?.querySelector(".lucide-notebook-pen")).toHaveClass(
      "text-(--context-chip-note)",
    );
    const state = screen.getByText("In progress", { exact: true });
    expect(state.element().parentElement?.querySelector(".lucide-circle-dot")).toBeInTheDocument();
    const repository = screen.getByText(REPOSITORY, { exact: true });
    await expect.element(repository).toHaveClass("font-mono");
    expect(repository.element().parentElement).toHaveTextContent("In progress · acme/widgets");
    const body = screen.getByText(EXCERPT, { exact: true });
    await expect.element(body).toHaveClass("line-clamp-5");
    expect(body.element().children).toHaveLength(0);
    const image = screen.getByRole("img", { name: "release-diagram.gif" });
    const bitmap = image.element().querySelector("img")!;
    await bitmap.decode();
    await expect.element(page.elementLocator(bitmap)).toBeVisible();
    expect(bitmap).toHaveAttribute("src", PIXEL);
    expect(bitmap).toHaveClass("object-cover");
    const timestamp = screen.getByText(/^As sent at Nov 23, 2026, 13:07$/);
    expect(timestamp.element().closest("footer")).not.toBeNull();
    expect(timestamp.element().closest("footer")?.previousElementSibling).toHaveAttribute(
      "data-slot",
      "separator",
    );
  } finally {
    __setClientSettingsForTests(previous);
  }
});

it("draws open, in progress and done with three different glyphs", async () => {
  const glyphs: Record<string, string[]> = {};
  for (const state of [
    { category: "open", name: "Open" },
    { category: "open", name: "In progress" },
    { category: "closed", name: "Done" },
  ] as const) {
    await using screen = await render(<NotePreviewCard note={{ ...NOTE, state }} />);
    const label = screen.getByText(state.name, { exact: true });
    await expect.element(label).toBeVisible();
    glyphs[state.name] = [...label.element().parentElement!.querySelector("svg")!.classList].filter(
      (token) => token.startsWith("lucide-"),
    );
  }
  expect(glyphs).toEqual({
    Open: ["lucide-circle"],
    "In progress": ["lucide-circle-dot"],
    Done: ["lucide-circle-check"],
  });
});

it("ends a long or truncated body with a single ellipsis", async () => {
  const body = "x".repeat(48_000);
  await using screen = await render(<NotePreviewCard note={{ ...NOTE, body, truncated: true }} />);

  const paragraph = screen.getByText(/^xxx/).element();
  expect(paragraph.textContent).toMatch(/^x+…$/);
  expect(paragraph.textContent!.length).toBeLessThan(1_000);
  expect(paragraph).toHaveClass("line-clamp-5", "wrap-anywhere");
});

it("ends a short truncated body with an ellipsis", async () => {
  await using screen = await render(
    <NotePreviewCard note={{ ...NOTE, body: "Short body", truncated: true }} />,
  );

  await expect.element(screen.getByText("Short body…", { exact: true })).toBeVisible();
});

it("keeps a heading that differs from the title and drops markup", async () => {
  await using screen = await render(
    <NotePreviewCard note={{ ...NOTE, body: "# Rollout notes\n\nShip `widgets` first." }} />,
  );

  await expect
    .element(screen.getByText("Rollout notes Ship widgets first.", { exact: true }))
    .toBeVisible();
});

it.each([
  { day: 22, year: 2026, label: /^As sent at Nov 22, 2026, 1:07\sPM$/ },
  { day: 21, year: 2026, label: /^As sent at Nov 21, 2026, 1:07\sPM$/ },
  { day: 23, year: 2025, label: /^As sent at Nov 23, 2025, 1:07\sPM$/ },
])(
  "formats older send times as an absolute date and time ($label)",
  async ({ day, year, label }) => {
    using _clock = fakeTimers({ now: new Date(2026, 10, 23, 15, 0) });
    const previous = getClientSettings();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" });
    try {
      await using screen = await render(
        <NotePreviewCard
          note={{ ...NOTE, sentAt: new Date(year, 10, day, 13, 7).toISOString() }}
        />,
      );

      await expect.element(screen.getByText(label)).toBeVisible();
    } finally {
      __setClientSettingsForTests(previous);
    }
  },
);

it("updates the preview when the user's timestamp setting changes", async () => {
  using _clock = fakeTimers({ now: new Date(2026, 10, 23, 15, 0) });
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  try {
    await using screen = await render(
      <NotePreviewCard note={{ ...NOTE, sentAt: new Date(2026, 10, 23, 13, 7).toISOString() }} />,
    );
    await expect.element(screen.getByText(/^As sent at .*13:07$/)).toBeVisible();
    await act(() => persistClientSettingsPatch({ timestampFormat: "12-hour" }, async () => {}));
    await expect.element(screen.getByText(/^As sent at .*1:07\sPM$/)).toBeVisible();
  } finally {
    __setClientSettingsForTests(previous);
  }
});

it("places the supplied action after the send time in the footer", async () => {
  using _clock = fakeTimers({ now: new Date(2026, 10, 23, 15, 0) });
  await using screen = await render(
    <NotePreviewCard
      note={{ ...NOTE, sentAt: new Date(2026, 10, 23, 13, 7).toISOString() }}
      action={<button type="button">Review checklist</button>}
    />,
  );

  const action = screen.getByRole("button", { name: "Review checklist" }).element();
  const footer = action.closest("footer");
  expect(footer?.firstElementChild?.textContent).toMatch(/^As sent at /);
  expect(footer?.lastElementChild).toContainElement(action);
  expect(action.parentElement).toHaveClass("ms-auto");
});

it("keeps an action-only footer for a note that was never sent", async () => {
  await using screen = await render(
    <NotePreviewCard note={NOTE} action={<button type="button">Review checklist</button>} />,
  );

  const action = screen.getByRole("button", { name: "Review checklist" }).element();
  expect(action.closest("footer")?.textContent).toBe("Review checklist");
  expect(action.parentElement).toHaveClass("ms-auto");
  await expect.element(screen.getByText(/^As sent at /)).not.toBeInTheDocument();
});

it.each([null, false])("omits the footer for an empty action (%j)", async (action) => {
  await using screen = await render(<NotePreviewCard note={NOTE} action={action} />);

  expect(screen.container.querySelector("footer")).not.toBeInTheDocument();
});

it("keeps a numeric zero action in the footer", async () => {
  await using screen = await render(<NotePreviewCard note={NOTE} action={0} />);

  expect(screen.getByText("0", { exact: true }).element().closest("footer")?.textContent).toBe("0");
});

it("renders no action when the note has only a send time", async () => {
  using _clock = fakeTimers({ now: new Date(2026, 10, 23, 15, 0) });
  await using screen = await render(
    <NotePreviewCard note={{ ...NOTE, sentAt: new Date(2026, 10, 23, 13, 7).toISOString() }} />,
  );

  const footer = screen
    .getByText(/^As sent at /)
    .element()
    .closest("footer");
  expect(footer?.children).toHaveLength(1);
});

it.each([null, "", "no recorded date"])(
  "omits the footer and separator without an action or usable send time (%j)",
  async (sentAt) => {
    await using screen = await render(<NotePreviewCard note={{ ...NOTE, sentAt }} />);

    expect(screen.container.querySelector("footer")).not.toBeInTheDocument();
    expect(screen.container.querySelector('[data-slot="separator"]')).not.toBeInTheDocument();
    await expect.element(screen.getByText(/^As sent at /)).not.toBeInTheDocument();
  },
);

it.each([null, ""])(
  "shows a named neutral tile when the preview URL is missing (%j)",
  async (previewUrl) => {
    await using screen = await render(
      <NotePreviewCard
        note={{ ...NOTE, images: [{ id: "diagram", name: "release-diagram.gif", previewUrl }] }}
      />,
    );

    const tile = screen.getByRole("img", { name: "release-diagram.gif" }).element();
    expect(tile).toHaveClass("bg-muted");
    expect(tile.querySelector(".lucide-image")).toBeInTheDocument();
    expect(tile.querySelector("img")).not.toBeInTheDocument();
    await expect.element(screen.getByText(TITLE, { exact: true })).toBeVisible();
  },
);

it("keeps neutral backgrounds while images load and settles each tile independently", async () => {
  await using screen = await render(
    <NotePreviewCard
      note={{
        ...NOTE,
        images: [
          { id: "checks", name: "checks.png", previewUrl: UNREADABLE_IMAGE },
          { id: "diagram", name: "release-diagram.gif", previewUrl: PIXEL },
        ],
      }}
    />,
    { container: holdNativeImageEvents() },
  );

  const checks = screen.getByRole("img", { name: "checks.png" }).element();
  const diagram = screen.getByRole("img", { name: "release-diagram.gif" }).element();
  const checksImage = checks.querySelector("img")!;
  const diagramImage = diagram.querySelector("img")!;
  expect(checks).toHaveClass("bg-muted", "size-12");
  expect(diagram).toHaveClass("bg-muted", "size-12");
  expect(checksImage).toHaveClass("invisible");
  expect(diagramImage).toHaveClass("invisible");
  expect(diagram.querySelector(".lucide-image")).not.toBeInTheDocument();

  await diagramImage.decode();
  await act(() => diagramImage.dispatchEvent(new Event("load")));
  expect(diagramImage).not.toHaveClass("invisible");
  expect(checksImage).toHaveClass("invisible");

  await expect(checksImage.decode()).rejects.toThrow();
  await act(() => checksImage.dispatchEvent(new Event("error")));
  expect(checks).toHaveAccessibleName("checks.png");
  expect(checks).toHaveClass("bg-muted");
  expect(checks.querySelector(".lucide-image")).toBeInTheDocument();
  expect(checks.querySelector("img")).not.toBeInTheDocument();
  expect(diagram.querySelector("img")).toBe(diagramImage);
  expect(diagramImage).not.toHaveClass("invisible");
  await expect.element(screen.getByText(TITLE, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(REPOSITORY, { exact: true })).toBeVisible();
});

it("shows a replacement URL for the same attachment after an earlier load fails", async () => {
  const image = { id: "checks", name: "checks.png", previewUrl: UNREADABLE_IMAGE };
  await using screen = await render(<NotePreviewCard note={{ ...NOTE, images: [image] }} />, {
    container: holdNativeImageEvents(),
  });
  const tile = screen.getByRole("img", { name: "checks.png" });
  const oldImage = tile.element().querySelector("img")!;
  await act(() => oldImage.dispatchEvent(new Event("error")));
  expect(tile.element().querySelector(".lucide-image")).toBeInTheDocument();

  await screen.rerender(
    <NotePreviewCard note={{ ...NOTE, images: [{ ...image, previewUrl: PIXEL }] }} />,
  );
  const replacement = tile.element().querySelector("img")!;
  expect(replacement).toHaveAttribute("src", PIXEL);
  expect(replacement).toHaveClass("invisible");
  await replacement.decode();
  await act(() => replacement.dispatchEvent(new Event("load")));
  await act(() => oldImage.dispatchEvent(new Event("error")));
  expect(tile.element().querySelector("img")).toBe(replacement);
  expect(replacement).not.toHaveClass("invisible");
});

it("shows only the repository in the meta line when the state is absent", async () => {
  await using screen = await render(<NotePreviewCard note={{ ...NOTE, state: null }} />);

  const repo = screen.getByText(REPOSITORY, { exact: true }).element();
  expect(repo.parentElement?.textContent).toBe(REPOSITORY);
  expect(repo.parentElement?.querySelector("svg")).not.toBeInTheDocument();
});

it("shows only the state in the meta line when the repository is absent", async () => {
  await using screen = await render(<NotePreviewCard note={{ ...NOTE, repository: null }} />);

  const state = screen.getByText("In progress", { exact: true }).element();
  expect(state.parentElement?.parentElement?.textContent).toBe("In progress");
  expect(screen.container.querySelector(".font-mono")).not.toBeInTheDocument();
});

it("omits the meta line when both state and repository are absent", async () => {
  await using screen = await render(
    <NotePreviewCard note={{ ...NOTE, state: null, repository: null }} />,
  );

  const title = screen.getByText(TITLE, { exact: true }).element();
  expect(title.parentElement?.nextElementSibling?.textContent).toBe(EXCERPT);
});

it.each(["", " \n "])(
  "shows only the title, meta and footer for an empty note (%j)",
  async (body) => {
    await using screen = await render(
      <NotePreviewCard
        note={{ ...NOTE, body, truncated: true }}
        action={<button type="button">Review checklist</button>}
      />,
    );

    const title = screen.getByText(TITLE, { exact: true }).element();
    const meta = screen.getByText(REPOSITORY, { exact: true }).element().parentElement;
    const action = screen.getByRole("button", { name: "Review checklist" }).element();
    const footer = action.closest("footer");
    expect(title.parentElement?.nextElementSibling).toBe(meta);
    expect(meta?.nextElementSibling).toBe(footer?.previousElementSibling);
    expect(footer?.nextElementSibling).toBeNull();
    expect(screen.container.querySelector(".line-clamp-5")).not.toBeInTheDocument();
    expect(screen.getByRole("img").elements()).toHaveLength(0);
  },
);

it.each([
  { state: { name: "Queued for review", category: "open" }, glyph: "circle-dot" },
  { state: { name: "Done", category: "closed", closeReason: "completed" }, glyph: "circle-check" },
] as const)("shows the state name as sent with its $glyph glyph", async ({ state, glyph }) => {
  await using screen = await render(<NotePreviewCard note={{ ...NOTE, state }} />);

  const label = screen.getByText(state.name, { exact: true }).element();
  expect(label.parentElement?.querySelector(`.lucide-${glyph}`)).toBeInTheDocument();
});

it("opens the portalled preview only after the keyboard focus delay", async () => {
  await using screen = await render(
    <NotePreviewHoverCard note={NOTE} trigger={<button type="button">Preview checklist</button>} />,
  );
  using _timers = fakeTimers();
  const trigger = screen
    .getByRole("button", { name: "Preview checklist" })
    .element() as HTMLElement;
  const title = page.getByText(TITLE, { exact: true });
  expect(title.elements()).toHaveLength(0);

  await act(() => trigger.focus());
  expect(trigger).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(349));
  expect(title.elements()).toHaveLength(0);
  await act(() => vi.advanceTimersByTimeAsync(1));

  const popup = title.element().closest<HTMLElement>('[data-slot="preview-card-popup"]');
  expect(popup).not.toBeNull();
  expect(popup).toHaveClass("w-80", "max-w-[calc(100vw-2rem)]");
  expect(screen.container).not.toContainElement(popup!);
});

const catalogs = import.meta.glob<Record<string, unknown>>("../../../i18n/translations/*.json", {
  import: "default",
});

const sendTimeSource = ["As sent at ", ["time"]];

const labelsTheTime = (value: unknown) =>
  Array.isArray(value) &&
  value.some((part) => Array.isArray(part) && part[0] === "time") &&
  value.some((part) => typeof part === "string" && /\S/.test(part));

it.each(SUPPORTED_LOCALES)("carries the send time label in the %s catalog", async (locale) => {
  const english = await catalogs["../../../i18n/translations/en.json"]!();
  const key = Object.keys(english).find(
    (id) => JSON.stringify(english[id]) === JSON.stringify(sendTimeSource),
  );
  expect(key).toBeDefined();
  const catalog = await catalogs[`../../../i18n/translations/${locale}.json`]!();
  expect(labelsTheTime(catalog[key!])).toBe(true);
  if (locale !== "en") expect(catalog[key!]).not.toEqual(sendTimeSource);
});
