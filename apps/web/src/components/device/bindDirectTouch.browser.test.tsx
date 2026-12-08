import "~/index.css";
import type { DesktopDirectTouchEvent, DesktopDirectTouchRegion } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AlertDialog, AlertDialogPopup, AlertDialogTitle } from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { act, render, stubGlobal } from "../../../test/render";
import { bindDirectTouch, coverDeviceTouch } from "./bindDirectTouch";

function setup() {
  const regions: DesktopDirectTouchRegion[] = [];
  let listener: ((event: DesktopDirectTouchEvent) => void) | null = null;
  const bridge = stubGlobal("desktopBridge", {
    setDirectTouchRegion: (region: DesktopDirectTouchRegion) => regions.push(region),
    onDirectTouch: (next: (event: DesktopDirectTouchEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  });
  const interaction = {
    begin: vi.fn(() => true),
    move: vi.fn(),
    end: vi.fn(),
    cancel: vi.fn(),
  };
  const touch = (
    phase: DesktopDirectTouchEvent["phase"],
    contact: number,
    at: Element | { x: number; y: number },
    offset = 0,
  ) => {
    const point =
      at instanceof Element
        ? (() => {
            const rect = at.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          })()
        : at;
    return act(() =>
      listener?.({
        region: regions[0]!.region,
        phase,
        contact,
        x: point.x + offset,
        y: point.y + offset,
      }),
    );
  };
  return { bridge, regions, interaction, touch, listening: () => listener !== null };
}

const home = vi.fn();

function Panel() {
  return (
    <div role="application" tabIndex={0} className="relative h-[400px] w-[300px]">
      <canvas data-testid="canvas" className="absolute inset-0 size-full" />
      <aside data-device-touch-controls="" className="absolute top-2 right-2 flex flex-col gap-1">
        <Button size="icon-sm" aria-label="Home" onClick={home}>
          H
        </Button>
        <Button size="icon-sm" aria-label="Off" disabled onClick={home}>
          O
        </Button>
        <Menu>
          <MenuTrigger render={<Button size="icon-sm" aria-label="Rotate" />}>R</MenuTrigger>
          <MenuPopup side="left">
            <MenuItem>Portrait</MenuItem>
          </MenuPopup>
        </Menu>
      </aside>
    </div>
  );
}

it("registers the visible canvas, routes its contacts as fingers, and unregisters on dispose", async () => {
  const { bridge, regions, interaction, touch, listening } = setup();
  using _bridge = bridge;
  await using screen = await render(<Panel />, { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const binding = bindDirectTouch(canvas, interaction)!;
  const rect = canvas.getBoundingClientRect();
  expect(regions).toEqual([
    {
      region: expect.any(Number),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    },
  ]);

  const center = { x: rect.left + rect.width / 4, y: rect.top + rect.height / 2 };
  await touch("begin", 1, center);
  await touch("move", 1, { x: center.x, y: center.y + 40 });
  await touch("begin", 2, { x: 1, y: 1 });
  await touch("end", 1, { x: center.x, y: center.y + 40 });
  await touch("cancel", 2, { x: 1, y: 1 });
  expect(interaction.begin.mock.calls).toEqual([
    [-1, { x: 0.25, y: 0.5 }, { finger: true }],
    [-2, { x: (1 - rect.left) / rect.width, y: (1 - rect.top) / rect.height }, { finger: true }],
  ]);
  expect(interaction.end.mock.calls).toEqual([[-1]]);
  expect(interaction.cancel.mock.calls).toEqual([[-2]]);
  expect(document.activeElement).toBe(screen.container.querySelector('[role="application"]'));

  await touch("begin", 3, center);
  await touch("cancel", 0, { x: 0, y: 0 });
  expect(interaction.cancel).toHaveBeenLastCalledWith();

  binding.dispose();
  expect(regions.at(-1)).toEqual({ region: regions[0]!.region, rect: null });
  expect(listening()).toBe(false);
});

it("presses an enabled control over the canvas once, only for a still single-finger tap", async () => {
  const { bridge, interaction, touch } = setup();
  using _bridge = bridge;
  await using screen = await render(<Panel />, { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const binding = bindDirectTouch(canvas, interaction)!;
  const button = screen.container.querySelector('[aria-label="Home"]')!;
  home.mockClear();

  await touch("begin", 1, button);
  await touch("move", 1, button, 4);
  await touch("end", 1, button, 4);
  expect(home).toHaveBeenCalledOnce();

  await touch("begin", 2, button);
  await touch("move", 2, button, 12);
  await touch("end", 2, button);
  await touch("begin", 3, button);
  await touch("begin", 4, canvas);
  await touch("end", 3, button);
  await touch("end", 4, canvas);
  await touch("begin", 5, button);
  await touch("cancel", 5, button);
  await touch("end", 5, button);
  await touch("begin", 7, button);
  await touch("begin", 8, button);
  await touch("end", 8, button);
  await touch("begin", 9, button);
  await touch("end", 9, button);
  await touch("end", 7, button);
  await touch("begin", 6, screen.container.querySelector('[aria-label="Off"]')!);
  await touch("end", 6, screen.container.querySelector('[aria-label="Off"]')!);
  expect(home).toHaveBeenCalledOnce();
  expect(interaction.begin).not.toHaveBeenCalled();
  binding.dispose();
});

it("opens a menu from a tapped trigger, and pauses capture while a popup or dialog is open", async () => {
  const { bridge, regions, interaction, touch } = setup();
  using _bridge = bridge;
  const view = (overlay?: ReactNode) => (
    <>
      <Panel />
      {overlay}
    </>
  );
  await using screen = await render(view(), { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const binding = bindDirectTouch(canvas, interaction)!;
  const registered = regions.at(-1)!.rect;
  expect(registered).not.toBeNull();

  await touch("begin", 1, screen.container.querySelector('[aria-label="Rotate"]')!);
  await touch("end", 1, screen.container.querySelector('[aria-label="Rotate"]')!);
  await expect.element(page.getByRole("menuitem", { name: "Portrait" })).toBeVisible();
  expect(regions.at(-1)!.rect).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menuitem", { name: "Portrait" })).not.toBeInTheDocument();
  expect(regions.at(-1)!.rect).toEqual(registered);

  await screen.rerender(
    view(
      <Dialog open>
        <DialogPopup>
          <DialogTitle>Settings</DialogTitle>
        </DialogPopup>
      </Dialog>,
    ),
  );
  expect(regions.at(-1)!.rect).toBeNull();
  await screen.rerender(view());
  await expect.poll(() => regions.at(-1)!.rect).toEqual(registered);

  await screen.rerender(
    view(
      <AlertDialog open>
        <AlertDialogPopup>
          <AlertDialogTitle>Erase device?</AlertDialogTitle>
        </AlertDialogPopup>
      </AlertDialog>,
    ),
  );
  expect(regions.at(-1)!.rect).toBeNull();
  await screen.rerender(view());
  await expect.poll(() => regions.at(-1)!.rect).toEqual(registered);
  binding.dispose();
});

it("scrolls an overflowing control rail with a swipe that starts on a control", async () => {
  const { bridge, interaction, touch } = setup();
  using _bridge = bridge;
  await using screen = await render(<Panel />, { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const rail = screen.container.querySelector<HTMLElement>("[data-device-touch-controls]")!;
  rail.style.height = "40px";
  rail.style.overflowY = "auto";
  const binding = bindDirectTouch(canvas, interaction)!;
  const button = screen.container.querySelector('[aria-label="Home"]')!;
  const { x, y } = (() => {
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })();
  home.mockClear();

  await touch("begin", 1, { x, y });
  await touch("move", 1, { x, y: y - 6 });
  await touch("move", 1, { x, y: y - 20 });
  expect(rail.scrollTop).toBe(20);
  await touch("end", 1, { x, y: y - 20 });
  await touch("begin", 2, { x, y });
  await touch("move", 2, { x, y: y - 30 });
  await touch("end", 2, { x, y: y - 30 });
  expect(rail.scrollTop).toBeGreaterThan(20);
  expect(home).not.toHaveBeenCalled();
  expect(interaction.begin).not.toHaveBeenCalled();
  binding.dispose();
});

it("re-registers a canvas that moved without resizing when a touch reaches it as a pointer", async () => {
  const { bridge, regions, interaction } = setup();
  using _bridge = bridge;
  await using screen = await render(<Panel />, { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const binding = bindDirectTouch(canvas, interaction)!;
  const before = regions.at(-1)!.rect!.x;
  canvas.parentElement!.style.marginLeft = "40px";
  canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(regions.at(-1)!.rect!.x).toBe(before + 40);
  binding.dispose();
});

it("pauses capture while a panel covers the canvas, so the panel gets ordinary touch input", async () => {
  const { bridge, regions, interaction } = setup();
  using _bridge = bridge;
  const Covered = (props: { readonly left: number | null }) => (
    <div className="flex">
      <Panel />
      {props.left === null ? null : (
        <div
          ref={coverDeviceTouch}
          className="absolute top-0 h-[400px] w-[100px]"
          style={{ left: props.left }}
        />
      )}
    </div>
  );
  await using screen = await render(<Covered left={null} />, { router: false });
  const canvas = screen.container.querySelector("canvas")!;
  const binding = bindDirectTouch(canvas, interaction)!;
  const rect = regions.at(-1)!.rect;
  expect(rect).not.toBeNull();
  await screen.rerender(<Covered left={rect!.x + rect!.width - 50} />);
  expect(regions.at(-1)!.rect).toBeNull();
  await screen.rerender(<Covered left={null} />);
  expect(regions.at(-1)!.rect).toEqual(rect);
  await screen.rerender(<Covered left={rect!.x + rect!.width + 20} />);
  expect(regions.at(-1)!.rect).toEqual(rect);
  binding.dispose();
});
