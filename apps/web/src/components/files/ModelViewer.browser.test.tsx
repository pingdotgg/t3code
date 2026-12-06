import { loadModel } from "@t3tools/client-runtime/model-preview/load";
import { ModelScene } from "@t3tools/client-runtime/model-preview/scene";
import { disposeThreeObject } from "@t3tools/client-runtime/three/dispose-object";
import { EnvironmentId } from "@t3tools/contracts";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn<() => Promise<string | null>>() }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => refresh,
}));

/** The scene each viewer mounts, so a case can check what the dock did to it. */
function watchScenes() {
  const mount = vi.spyOn(ModelScene, "mount");
  return {
    get current() {
      const scene = mount.mock.results.at(-1)?.value;
      if (!(scene instanceof ModelScene)) throw new Error("no scene mounted");
      return scene;
    },
    /** The material the mounted model's first mesh renders with. */
    get material() {
      let material: unknown;
      mount.mock.calls.at(-1)?.[1].content.traverse((object) => {
        if (material === undefined && "material" in object) material = object.material;
      });
      if (!material) throw new Error("no mesh material");
      return material;
    },
    [Symbol.dispose]: () => mount.mockRestore(),
  };
}

const distance = (scene: ModelScene) => scene.view.position.distanceTo(scene.view.target);

function binaryStl() {
  const bytes = new ArrayBuffer(84 + 50);
  const view = new DataView(bytes);
  view.setUint32(80, 1, true);
  [0, 0, 0, 10, 0, 0, 0, 20, 0].forEach((value, index) =>
    view.setFloat32(84 + 12 + index * 4, value, true),
  );
  return new File([bytes], "bracket.stl");
}

/** A one-triangle 3MF; `quote` writes the root relationship and model attributes in `'` or `"`. */
async function threeMf(unit = "millimeter", quote = '"') {
  const q = (value: string) => `${quote}${value}${quote}`;
  // A comment before the root may quote a model tag of its own; only the root's unit counts.
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Exported in microns, e.g. <model unit="micron"> -->
<model unit=${q(unit)} xmlns=${q("http://schemas.microsoft.com/3dmanufacturing/core/2015/02")}>
  <resources>
    <basematerials id="1"><base name="Orange" displaycolor="#E8833AFF" /></basematerials>
    <object id="2" type="model" pid="1" pindex="0">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" /><vertex x="30" y="0" z="0" /><vertex x="0" y="40" z="5" />
        </vertices>
        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>
      </mesh>
    </object>
  </resources>
  <build><item objectid="2" /></build>
</model>`;
  const bytes = await new JSZip()
    .file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    )
    .file(
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns=${q("http://schemas.openxmlformats.org/package/2006/relationships")}><Relationship Target=${q("/3D/3dmodel.model")} Id=${q("rel0")} Type=${q("http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel")}/></Relationships>`,
    )
    .file("3D/3dmodel.model", model)
    .generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
  return new File([bytes], "part.3mf", { type: "application/zip" });
}

async function renderModel(file: File, width: number) {
  return render(
    <div
      data-testid="pane"
      style={{ width, height: 640, display: "flex", flexDirection: "column" }}
    >
      <AttachmentFilePreview
        name={file.name}
        mimeType={file.type}
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
}

/**
 * Applies the app's `(pointer: coarse)` rules unconditionally to this document only. Emulating
 * touch through the browser would also switch the pointer for test files running beside this one.
 */
function applyCoarsePointerStyles() {
  const rules: string[] = [];
  const collect = (list: CSSRuleList, wrap: (css: string) => string) => {
    for (const rule of Array.from(list)) {
      if (rule instanceof CSSMediaRule && rule.conditionText.includes("pointer: coarse")) {
        rules.push(wrap(Array.from(rule.cssRules, (inner) => inner.cssText).join("")));
      } else if (rule instanceof CSSStyleRule) {
        collect(rule.cssRules, (css) => wrap(`${rule.selectorText}{${css}}`));
      } else if (rule instanceof CSSLayerBlockRule) {
        collect(rule.cssRules, (css) => wrap(`@layer ${rule.name}{${css}}`));
      } else if (rule instanceof CSSGroupingRule) {
        collect(rule.cssRules, wrap);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) collect(sheet.cssRules, (css) => css);
  expect(rules.join("")).toContain("min-h-11");
  const style = document.createElement("style");
  style.textContent = rules.join("\n");
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

describe("ModelViewer", () => {
  it("shows stats in the subheader and a dock that switches shading", async () => {
    using scenes = watchScenes();
    await using screen = await renderModel(binaryStl(), 1000);
    await expect.element(screen.getByText("1 mesh · 1 tris · 10 × 20 × 0 mm")).toBeVisible();
    const dock = screen.getByRole("toolbar", { name: "3D view controls" });
    await expect.element(dock).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Fit model to view" })).toBeVisible();

    const original = scenes.material;
    const shade = async (current: string, next: string) => {
      await userEvent.click(screen.getByRole("button", { name: `Shading: ${current}` }));
      await userEvent.click(page.getByRole("menuitemradio", { name: next }));
      await expect.element(screen.getByRole("button", { name: `Shading: ${next}` })).toBeVisible();
    };
    await shade("Shaded", "Clay");
    expect(scenes.current.shading).toBe("clay");
    // Clay is a neutral matte stand-in for the model's own material.
    expect(scenes.material).not.toBe(original);
    expect(scenes.material).toMatchObject({
      type: "MeshStandardMaterial",
      wireframe: false,
      roughness: 0.85,
    });
    await shade("Clay", "Wireframe");
    expect(scenes.current.shading).toBe("wireframe");
    expect(scenes.material).toMatchObject({ wireframe: true });
    await shade("Wireframe", "Shaded");
    expect(scenes.material).toBe(original);
  });

  it("toggles the floor grid and applies camera presets without moving dock controls", async () => {
    using scenes = watchScenes();
    await using screen = await renderModel(binaryStl(), 1000);
    const grid = screen.getByRole("button", { name: "Floor grid" });
    const fit = screen.getByRole("button", { name: "Fit model to view" });
    await expect.element(grid).toHaveAttribute("aria-pressed", "true");
    const dock = screen.getByRole("toolbar", { name: "3D view controls" }).element();
    const fitBefore =
      fit.element().getBoundingClientRect().left - dock.getBoundingClientRect().left;
    expect(scenes.current.gridVisible).toBe(true);
    await userEvent.click(grid);
    expect(scenes.current.gridVisible).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Camera preset: Iso" }));
    for (const preset of ["Iso", "Front", "Back", "Left", "Right", "Top"]) {
      await expect.element(page.getByRole("menuitemradio", { name: preset })).toBeVisible();
    }
    await userEvent.click(page.getByRole("menuitemradio", { name: "Top" }));
    await expect.element(screen.getByRole("button", { name: "Camera preset: Top" })).toBeVisible();
    // Icon-only view controls never shift neighbouring controls when the active preset changes.
    expect(fit.element().getBoundingClientRect().left - dock.getBoundingClientRect().left).toBe(
      fitBefore,
    );
    const { position, target } = scenes.current.view;
    expect(position.clone().sub(target).normalize().y).toBeCloseTo(1, 3);
  });

  it("sizes the dock pills at desktop and phone widths", async () => {
    for (const [width, pillHeight, pillRadius, controlHeight, controlRadius, gridWidth] of [
      [1000, 36, "10px", 28, "7px", 30],
      [390, 38, "12px", 30, "9px", 32],
    ] as const) {
      await using screen = await renderModel(binaryStl(), width);
      const dock = screen.getByRole("toolbar", { name: "3D view controls" });
      await expect.element(dock).toBeVisible();
      const leftPill = dock.element().firstElementChild as HTMLElement;
      expect(leftPill.getBoundingClientRect().height).toBe(pillHeight);
      expect(getComputedStyle(leftPill).borderTopLeftRadius).toBe(pillRadius);
      const grid = screen.getByRole("button", { name: "Floor grid" }).element();
      expect(grid.getBoundingClientRect()).toMatchObject({
        width: gridWidth,
        height: controlHeight,
      });
      expect(getComputedStyle(grid).borderTopLeftRadius).toBe(controlRadius);
      const preset = screen.getByRole("button", { name: "Camera preset: Iso" }).element();
      expect(preset.getBoundingClientRect().height).toBe(controlHeight);
      expect(preset.querySelectorAll("svg")).toHaveLength(1);
    }
  });

  it("gives each phone dock control a touch target clear of its neighbours", async () => {
    using _coarse = applyCoarsePointerStyles();
    await using screen = await renderModel(binaryStl(), 390);
    const dock = screen.getByRole("toolbar", { name: "3D view controls" });
    await expect.element(dock).toBeVisible();
    const controls = Array.from(dock.element().querySelectorAll("button"));
    // The control a tap at this point reaches; real taps would steal focus from parallel files.
    const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
    for (const control of controls) {
      const box = control.getBoundingClientRect();
      const middle = box.top + box.height / 2;
      const label = control.ariaLabel ?? "";
      // Both edges belong to the control itself, never to a neighbour's enlarged target.
      expect(hit(box.left + 0.5, middle), label).toBe(control);
      expect(hit(box.right - 0.5, middle), label).toBe(control);
      // The target still grows to 44 px tall above and below the visible control.
      expect(hit(box.left + box.width / 2, box.top - 6), label).toBe(control);
      expect(hit(box.left + box.width / 2, box.bottom + 6), label).toBe(control);
    }
  });

  it("keeps Fit directly on the icon dock at phone width without overflowing", async () => {
    await using screen = await renderModel(binaryStl(), 390);
    // The subheader keeps its room for the file name; the stats move to a bar over the view.
    await expect.element(screen.getByText("1 mesh · 1 tris · 10 × 20 × 0 mm")).toBeVisible();
    const dock = screen.getByRole("toolbar", { name: "3D view controls" });
    await expect.element(dock).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Fit model to view" })).toBeVisible();
    const dockBox = dock.element().getBoundingClientRect();
    expect(dockBox.left).toBeGreaterThanOrEqual(0);
    expect(dockBox.right).toBeLessThanOrEqual(390);
    expect(dock.element().scrollWidth).toBeLessThanOrEqual(dock.element().clientWidth);
    // The stats sit above the view, which sizes itself to the room below them.
    const stats = screen.getByText("1 mesh · 1 tris · 10 × 20 × 0 mm").element();
    const view = screen.getByRole("application").element();
    expect(view.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      stats.getBoundingClientRect().bottom,
    );
  });

  it("restores framing from Fit on the phone dock", async () => {
    using scenes = watchScenes();
    await using screen = await renderModel(binaryStl(), 390);
    await expect.element(screen.getByText("1 mesh · 1 tris · 10 × 20 × 0 mm")).toBeVisible();
    // The stats bar shrinks the view once the phone layout applies; frame against its final size.
    const view = screen.getByRole("application").element();
    const canvas = view.querySelector("canvas");
    const ratio = Math.min(window.devicePixelRatio, 2);
    await expect.poll(() => canvas?.height).toBe(Math.floor(view.clientHeight * ratio));
    const fitButton = screen.getByRole("button", { name: "Fit model to view" });
    await userEvent.click(fitButton);
    const framed = distance(scenes.current);
    (view as HTMLElement).focus();
    await userEvent.keyboard("++");
    expect(distance(scenes.current)).toBeLessThan(framed * 0.7);
    await userEvent.click(fitButton);
    expect(distance(scenes.current)).toBeCloseTo(framed, 3);
  });

  it("keeps a fitted model framed when the pane narrows, but not one the user zoomed", async () => {
    using scenes = watchScenes();
    await using screen = await renderModel(binaryStl(), 1000);
    await expect.element(screen.getByRole("toolbar", { name: "3D view controls" })).toBeVisible();
    const pane = screen.getByTestId("pane").element() as HTMLElement;
    const wide = distance(scenes.current);
    pane.style.width = "390px";
    await expect.poll(() => distance(scenes.current)).toBeGreaterThan(wide * 1.2);

    (screen.getByRole("application").element() as HTMLElement).focus();
    await userEvent.keyboard("+");
    const zoomed = distance(scenes.current);
    pane.style.width = "600px";
    const canvas = screen.getByRole("application").element().querySelector("canvas");
    await expect
      .poll(() => canvas?.width)
      .toBe(Math.floor(600 * Math.min(window.devicePixelRatio, 2)));
    expect(distance(scenes.current)).toBeCloseTo(zoomed, 5);
  });

  it("reaches the view and every dock control from the keyboard", async () => {
    await using screen = await renderModel(binaryStl(), 1000);
    await expect.element(screen.getByRole("toolbar", { name: "3D view controls" })).toBeVisible();
    const view = screen.getByRole("application");
    (view.element() as HTMLElement).focus();
    const reached: string[] = [];
    for (let step = 0; step < 4; step++) {
      await userEvent.keyboard("{Tab}");
      reached.push(document.activeElement?.getAttribute("aria-label") ?? "");
    }
    expect(reached).toEqual([
      "Shading: Shaded",
      "Floor grid",
      "Camera preset: Iso",
      "Fit model to view",
    ]);
  });

  it("opens a ZIP-labelled 3MF and a text-labelled ASCII STL attachment", async () => {
    await using archive = await renderModel(await threeMf(), 1000);
    await expect.element(archive.getByText("1 mesh · 1 tris · 30 × 40 × 5 mm")).toBeVisible();
    // Single-quoted XML attributes are as valid as double-quoted ones.
    await using inches = await renderModel(await threeMf("inch", "'"), 1000);
    await expect.element(inches.getByText("1 mesh · 1 tris · 762 × 1,016 × 127 mm")).toBeVisible();
    const ascii = new File(
      [
        "solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 4 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid part\n",
      ],
      "part.stl",
      { type: "text/plain" },
    );
    await using text = await renderModel(ascii, 1000);
    await expect.element(text.getByText("1 mesh · 1 tris · 4 × 2 × 0 mm")).toBeVisible();
  });

  it("decodes a 3MF's embedded texture before handing the model over", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")?.fillRect(0, 0, 2, 2);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    const bytes = await new JSZip()
      .file(
        "[Content_Types].xml",
        `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="png" ContentType="image/png"/></Types>`,
      )
      .file(
        "_rels/.rels",
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
      )
      .file(
        "3D/_rels/3dmodel.model.rels",
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/Textures/skin.png" Id="tex0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture"/></Relationships>`,
      )
      .file(
        "3D/3dmodel.model",
        `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <texture2d id="1" path="/3D/Textures/skin.png" contenttype="image/png" />
    <texture2dgroup id="2" texid="1">
      <tex2coord u="0" v="0" /><tex2coord u="1" v="0" /><tex2coord u="0" v="1" />
    </texture2dgroup>
    <object id="3" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" /><vertex x="30" y="0" z="0" /><vertex x="0" y="40" z="5" />
        </vertices>
        <triangles><triangle v1="0" v2="1" v3="2" pid="2" p1="0" p2="1" p3="2" /></triangles>
      </mesh>
    </object>
  </resources>
  <build><item objectid="3" /></build>
</model>`,
      )
      .file("3D/Textures/skin.png", (await png?.arrayBuffer()) ?? new ArrayBuffer(0))
      .generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    const loaded = await loadModel({
      bytes,
      format: "3mf",
      path: null,
      signal: new AbortController().signal,
    });
    const images: unknown[] = [];
    loaded.content.traverse((object) => {
      const material = "material" in object ? object.material : null;
      const map =
        material && typeof material === "object" && "map" in material ? material.map : null;
      if (map && typeof map === "object" && "image" in map) images.push(map.image);
    });
    disposeThreeObject(loaded.content);
    // Decoded as the model is handed over, so the first frame and any capture show it.
    expect(images).toHaveLength(1);
    expect(images[0]).toBeInstanceOf(HTMLImageElement);
    expect(images[0]).toMatchObject({ complete: true, naturalWidth: 2 });
  });

  it("retries a failed remote model with a freshly authorized URL", async () => {
    const expired = URL.createObjectURL(new Blob([new Uint8Array(200).fill(7)]));
    const renewed = URL.createObjectURL(binaryStl());
    refresh.mockReset().mockResolvedValueOnce(expired).mockResolvedValue(renewed);
    try {
      await using screen = await render(
        <div style={{ width: 1000, height: 640, display: "flex", flexDirection: "column" }}>
          <AttachmentFilePreview
            name="bracket.stl"
            mimeType="model/stl"
            sizeBytes={134}
            asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "bracket" }}
          />
        </div>,
      );
      const failure = screen.getByRole("alert").getByText("This 3D model could not be read.");
      await expect.element(failure).toBeVisible();
      expect(refresh).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await expect.element(screen.getByText("1 mesh · 1 tris · 10 × 20 × 0 mm")).toBeVisible();
      expect(refresh).toHaveBeenCalledTimes(2);
      await expect.element(screen.getByRole("toolbar")).toBeVisible();
    } finally {
      URL.revokeObjectURL(expired);
      URL.revokeObjectURL(renewed);
    }
  });
});
