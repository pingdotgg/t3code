import JSZip from "jszip";
import { BufferGeometry, Mesh, MeshStandardMaterial } from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { disposeThreeObject } from "../three/disposeObject.ts";
import { MODEL_MAX_BYTES, loadModel, type ModelCompanionReader } from "./load.ts";

const signal = new AbortController().signal;
const encode = (text: string) => new TextEncoder().encode(text).buffer;
/** A companion response; null when the file is missing. */
const served = (bytes: ArrayBuffer | null) => (bytes ? new Response(bytes) : null);

function binaryStl(options: { faces?: number; magicsColor?: boolean } = {}) {
  const bytes = new ArrayBuffer(84 + 50);
  const view = new DataView(bytes);
  if (options.magicsColor) new Uint8Array(bytes).set(new TextEncoder().encode("COLOR="), 0);
  view.setUint32(80, options.faces ?? 1, true);
  const vertices = [0, 0, 0, 10, 0, 0, 0, 20, 0];
  vertices.forEach((value, index) => view.setFloat32(84 + 12 + index * 4, value, true));
  // Magics face colour: bit 15 clear, red in the low five bits.
  view.setUint16(84 + 48, 31, true);
  return bytes;
}

function firstMaterial(content: { traverse: Mesh["traverse"] }) {
  let material: unknown;
  content.traverse((object) => {
    if (!material && object instanceof Mesh) material = object.material;
  });
  if (!(material instanceof MeshStandardMaterial)) throw new Error("no standard material");
  return material;
}

const OBJ = "mtllib part.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl red\nf 1 2 3\n";

const POSITIONS = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
const EMBEDDED_POSITIONS = `data:application/octet-stream;base64,${btoa(
  String.fromCharCode(...new Uint8Array(POSITIONS.buffer)),
)}`;
const POSITION_ACCESSOR = {
  bufferView: 0,
  componentType: 5126,
  count: 3,
  type: "VEC3",
  min: [0, 0, 0],
  max: [1, 1, 0],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("loadModel", () => {
  it("gives a plain STL a neutral material and keeps Magics colours", async () => {
    const plain = await loadModel({ bytes: binaryStl(), format: "stl", path: null, signal });
    expect(plain.summary).toMatchObject({ meshes: 1, triangles: 1, size: [10, 20, 0] });
    expect(firstMaterial(plain.content).vertexColors).toBe(false);
    const colored = await loadModel({
      bytes: binaryStl({ magicsColor: true }),
      format: "stl",
      path: null,
      signal,
    });
    expect(firstMaterial(colored.content).vertexColors).toBe(true);
  });

  it("rejects an STL whose face count exceeds its bytes before allocating", async () => {
    await expect(
      loadModel({ bytes: binaryStl({ faces: 0x7fffffff }), format: "stl", path: null, signal }),
    ).rejects.toMatchObject({ code: "model-invalid" });
    await expect(
      loadModel({ bytes: new ArrayBuffer(MODEL_MAX_BYTES + 1), format: "stl", path: null, signal }),
    ).rejects.toMatchObject({ code: "model-too-large" });
  });

  it("bounds a binary STL whose header only looks like ASCII to a case-insensitive check", async () => {
    const parse = vi.spyOn(STLLoader.prototype, "parse");
    const bytes = binaryStl({ faces: 0x7fffffff });
    // STLLoader matches lowercase `solid` byte for byte, so it would parse this as binary.
    new Uint8Array(bytes).set(new TextEncoder().encode("Solid part"), 0);
    await expect(loadModel({ bytes, format: "stl", path: null, signal })).rejects.toMatchObject({
      code: "model-invalid",
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it("reads an OBJ's sibling MTL and falls back to geometry without it", async () => {
    const readCompanion = vi.fn<ModelCompanionReader>(async (path) =>
      served(path === "models/part.mtl" ? encode("newmtl red\nKd 1 0 0\n") : null),
    );
    const textured = await loadModel({
      bytes: encode(OBJ),
      format: "obj",
      path: "models/part.obj",
      readCompanion,
      signal,
    });
    expect(readCompanion).toHaveBeenCalledWith("models/part.mtl", signal);
    expect(firstMaterial(textured.content).color.getHexString()).toBe("ff0000");

    const bare = await loadModel({
      bytes: encode(OBJ),
      format: "obj",
      path: "models/part.obj",
      readCompanion: async () => null,
      signal,
    });
    expect(bare.summary.triangles).toBe(1);
  });

  it("merges every MTL library an OBJ declares, resolving textures beside each one", async () => {
    const readCompanion = vi.fn<ModelCompanionReader>(async (path) =>
      served(
        path === "models/first.mtl"
          ? encode("newmtl red\nKd 1 0 0\n")
          : path === "models/lib/second.mtl"
            ? encode("newmtl blue\nKd 0 0 1\nmap_Kd tex/blue.png\n")
            : null,
      ),
    );
    const loaded = await loadModel({
      bytes: encode(
        "mtllib first.mtl\nmtllib lib/second.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl blue\nf 1 2 3\n",
      ),
      format: "obj",
      path: "models/part.obj",
      readCompanion,
      signal,
    });
    expect(firstMaterial(loaded.content).color.getHexString()).toBe("0000ff");
    expect(readCompanion).toHaveBeenCalledWith("models/lib/tex/blue.png", signal);
  });

  it("frees a parsed OBJ when it is closed while its textures decode", async () => {
    // An image that never finishes decoding keeps the load waiting on its textures.
    const image = { addEventListener: () => {}, removeEventListener: () => {}, src: "" };
    vi.stubGlobal("document", { createElementNS: () => image });
    const dispose = vi.spyOn(BufferGeometry.prototype, "dispose");
    const controller = new AbortController();
    const loading = loadModel({
      bytes: encode(OBJ),
      format: "obj",
      path: "models/part.obj",
      readCompanion: async (path) =>
        served(
          path === "models/part.mtl"
            ? encode("newmtl red\nKd 1 0 0\nmap_Kd red.png\n")
            : new Uint8Array([137, 80, 78, 71]).buffer,
        ),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(image.src).toMatch(/^blob:/));
    controller.abort(new Error("closed"));
    await expect(loading).rejects.toThrow("closed");
    expect(dispose).toHaveBeenCalled();
  });

  it("never reads companions outside the workspace or for attachments", async () => {
    const readCompanion = vi.fn<ModelCompanionReader>(async () => served(encode("newmtl red\n")));
    const escaped = OBJ.replace("part.mtl", "../../secret.mtl");
    await loadModel({
      bytes: encode(escaped),
      format: "obj",
      path: "a/part.obj",
      readCompanion,
      signal,
    });
    await loadModel({ bytes: encode(OBJ), format: "obj", path: null, readCompanion, signal });
    expect(readCompanion).not.toHaveBeenCalled();
  });

  it("loads a glTF's external buffer and reports a blocked one as missing data", async () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const gltf = (uri: string) =>
      encode(
        JSON.stringify({
          asset: { version: "2.0" },
          scene: 0,
          scenes: [{ nodes: [0] }],
          nodes: [{ mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
          buffers: [{ uri, byteLength: positions.byteLength }],
          bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
          accessors: [
            {
              bufferView: 0,
              componentType: 5126,
              count: 3,
              type: "VEC3",
              min: [0, 0, 0],
              max: [1, 1, 0],
            },
          ],
        }),
      );
    const readCompanion = vi.fn<ModelCompanionReader>(async (path) =>
      served(path === "scenes/part.bin" ? positions.slice().buffer : null),
    );
    const loaded = await loadModel({
      bytes: gltf("part.bin"),
      format: "gltf",
      path: "scenes/part.gltf",
      readCompanion,
      signal,
    });
    expect(loaded.summary.triangles).toBe(1);
    await expect(
      loadModel({
        bytes: gltf("../../outside.bin"),
        format: "gltf",
        path: "scenes/part.gltf",
        readCompanion,
        signal,
      }),
    ).rejects.toMatchObject({ code: "model-missing-data" });
    expect(readCompanion).toHaveBeenCalledTimes(1);
  });

  it("opens the displayed scene when a mesh outside it has no data", async () => {
    const readCompanion = vi.fn<ModelCompanionReader>(async () => null);
    const loaded = await loadModel({
      bytes: encode(
        JSON.stringify({
          asset: { version: "2.0" },
          scene: 0,
          scenes: [{ nodes: [0] }, { nodes: [1] }],
          nodes: [{ mesh: 0 }, { mesh: 1 }],
          meshes: [
            { primitives: [{ attributes: { POSITION: 0 } }] },
            { primitives: [{ attributes: { POSITION: 1 } }] },
          ],
          buffers: [
            { uri: EMBEDDED_POSITIONS, byteLength: POSITIONS.byteLength },
            { uri: "unused.bin", byteLength: POSITIONS.byteLength },
          ],
          bufferViews: [
            { buffer: 0, byteLength: POSITIONS.byteLength },
            { buffer: 1, byteLength: POSITIONS.byteLength },
          ],
          accessors: [POSITION_ACCESSOR, { ...POSITION_ACCESSOR, bufferView: 1 }],
        }),
      ),
      format: "gltf",
      path: "scenes/part.gltf",
      readCompanion,
      signal,
    });
    expect(loaded.summary).toMatchObject({ meshes: 1, triangles: 1 });
    expect(readCompanion).not.toHaveBeenCalled();
  });

  it("decodes only the displayed scene's images, so disposing it frees every bitmap", async () => {
    const bitmaps: Array<{ close: () => void; closed: boolean }> = [];
    class FakeImageBitmap {
      width = 1;
      height = 1;
      closed = false;
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("self", globalThis);
    vi.stubGlobal("ImageBitmap", FakeImageBitmap);
    vi.stubGlobal("createImageBitmap", async () => {
      const bitmap = new FakeImageBitmap();
      bitmaps.push(bitmap);
      return bitmap;
    });
    const readCompanion = vi.fn<ModelCompanionReader>(async () =>
      served(new Uint8Array([1, 2, 3]).buffer),
    );
    const textured = (texture: number) => ({
      pbrMetallicRoughness: { baseColorTexture: { index: texture } },
    });
    const loaded = await loadModel({
      bytes: encode(
        JSON.stringify({
          asset: { version: "2.0" },
          scene: 0,
          scenes: [{ nodes: [0] }, { nodes: [1] }],
          nodes: [{ mesh: 0 }, { mesh: 1 }],
          meshes: [
            { primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
            { primitives: [{ attributes: { POSITION: 0 }, material: 1 }] },
          ],
          materials: [textured(0), { ...textured(1), emissiveTexture: { index: 0 } }],
          textures: [{ source: 0 }, { source: 1 }],
          images: [{ uri: "shared.png" }, { uri: "extra.png" }],
          buffers: [{ uri: EMBEDDED_POSITIONS, byteLength: POSITIONS.byteLength }],
          bufferViews: [{ buffer: 0, byteLength: POSITIONS.byteLength }],
          accessors: [POSITION_ACCESSOR],
        }),
      ),
      format: "gltf",
      path: "scenes/part.gltf",
      readCompanion,
      signal,
    });
    expect(firstMaterial(loaded.content).map?.image).toBeInstanceOf(FakeImageBitmap);
    expect(readCompanion.mock.calls.map(([path]) => path)).toEqual(["scenes/shared.png"]);
    disposeThreeObject(loaded.content);
    expect(bitmaps).toHaveLength(1);
    expect(bitmaps.every((bitmap) => bitmap.closed)).toBe(true);
  });

  it("charges streamed companions as they arrive and stops once the allowance is spent", async () => {
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let streamed = 0;
    const cancelled: string[] = [];
    // Each library streams without a Content-Length and never ends on its own.
    const endless = (path: string) =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          streamed += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled.push(path);
        },
      });
    const readCompanion = vi.fn<ModelCompanionReader>(async (path) => new Response(endless(path)));
    const loaded = await loadModel({
      bytes: encode(
        "mtllib a.mtl\nmtllib b.mtl\nmtllib c.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n",
      ),
      format: "obj",
      path: "models/part.obj",
      readCompanion,
      signal,
    });
    expect(loaded.summary.triangles).toBe(1);
    expect(readCompanion.mock.calls.map(([path]) => path)).toEqual(["models/a.mtl"]);
    expect(cancelled).toEqual(["models/a.mtl"]);
    // Streams pull a chunk ahead of the reader; nothing beyond that is read.
    expect(streamed).toBeLessThanOrEqual(128 * 1024 * 1024 + 2 * chunk.byteLength);
  });

  it("cancels a companion whose declared size is over the allowance without reading it", async () => {
    const cancel = vi.fn();
    const pull = vi.fn();
    const loaded = await loadModel({
      bytes: encode(OBJ),
      format: "obj",
      path: "models/part.obj",
      readCompanion: async () =>
        new Response(new ReadableStream({ pull, cancel }), {
          headers: { "content-length": String(256 * 1024 * 1024) },
        }),
      signal,
    });
    expect(loaded.summary.triangles).toBe(1);
    expect(cancel).toHaveBeenCalled();
  });

  it("opens geometry whose separate image buffer is missing, without that texture", async () => {
    const manifest = encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        textures: [{ source: 0 }],
        images: [{ bufferView: 1, mimeType: "image/png" }],
        buffers: [
          { uri: EMBEDDED_POSITIONS, byteLength: POSITIONS.byteLength },
          { uri: "textures.bin", byteLength: 64 },
        ],
        bufferViews: [
          { buffer: 0, byteLength: POSITIONS.byteLength },
          { buffer: 1, byteLength: 64 },
        ],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 3,
            type: "VEC3",
            min: [0, 0, 0],
            max: [1, 1, 0],
          },
        ],
      }),
    );
    for (const path of ["scenes/part.gltf", null]) {
      const loaded = await loadModel({
        bytes: manifest,
        format: "gltf",
        path,
        readCompanion: async () => null,
        signal,
      });
      expect(loaded.summary.triangles).toBe(1);
      expect(firstMaterial(loaded.content).map).toBeNull();
    }
  });

  it("opens a static mesh whose animation buffer is missing, without that animation", async () => {
    const manifest = (animationUri: string) =>
      encode(
        JSON.stringify({
          asset: { version: "2.0" },
          scene: 0,
          scenes: [{ nodes: [0] }],
          nodes: [{ mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
          animations: [
            {
              channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
              samplers: [{ input: 1, output: 2 }],
            },
          ],
          buffers: [
            { uri: EMBEDDED_POSITIONS, byteLength: POSITIONS.byteLength },
            { uri: animationUri, byteLength: 16 },
          ],
          bufferViews: [
            { buffer: 0, byteLength: POSITIONS.byteLength },
            { buffer: 1, byteLength: 4 },
            { buffer: 1, byteOffset: 4, byteLength: 12 },
          ],
          accessors: [
            {
              bufferView: 0,
              componentType: 5126,
              count: 3,
              type: "VEC3",
              min: [0, 0, 0],
              max: [1, 1, 0],
            },
            { bufferView: 1, componentType: 5126, count: 1, type: "SCALAR", min: [0], max: [0] },
            { bufferView: 2, componentType: 5126, count: 1, type: "VEC3" },
          ],
        }),
      );
    for (const path of ["scenes/part.gltf", null]) {
      const loaded = await loadModel({
        bytes: manifest("animation.bin"),
        format: "gltf",
        path,
        readCompanion: async () => null,
        signal,
      });
      expect(loaded.summary.triangles).toBe(1);
    }
  });

  describe("glTF textures with WebP or AVIF alternatives", () => {
    /** Decoded images, tagged with the type of the file each was decoded from. */
    function decodeImages() {
      vi.stubGlobal("self", globalThis);
      vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({
        width: 1,
        height: 1,
        type: blob.type,
        close: () => {},
      }));
    }
    const manifest = (extension: string, alternate: string) =>
      encode(
        JSON.stringify({
          asset: { version: "2.0" },
          extensionsUsed: [extension],
          scene: 0,
          scenes: [{ nodes: [0] }],
          nodes: [{ mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
          materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
          textures: [{ source: 0, extensions: { [extension]: { source: 1 } } }],
          images: [{ uri: "skin.png" }, { uri: alternate }],
          buffers: [{ uri: EMBEDDED_POSITIONS, byteLength: POSITIONS.byteLength }],
          bufferViews: [{ buffer: 0, byteLength: POSITIONS.byteLength }],
          accessors: [
            {
              bufferView: 0,
              componentType: 5126,
              count: 3,
              type: "VEC3",
              min: [0, 0, 0],
              max: [1, 1, 0],
            },
          ],
        }),
      );
    const load = (bytes: ArrayBuffer, available: ReadonlyArray<string>) =>
      loadModel({
        bytes,
        format: "gltf",
        path: "scenes/part.gltf",
        readCompanion: async (path) =>
          served(available.includes(path) ? new Uint8Array([1, 2, 3]).buffer : null),
        signal,
      });

    it.each([
      ["EXT_texture_webp", "skin.webp", "image/webp"],
      ["EXT_texture_avif", "skin.avif", "image/avif"],
    ])("keeps the %s image when the core image is missing", async (extension, file, type) => {
      decodeImages();
      const loaded = await load(manifest(extension, file), [`scenes/${file}`]);
      expect(firstMaterial(loaded.content).map?.image).toMatchObject({ type });
    });

    it.each([
      ["EXT_texture_webp", "skin.webp"],
      ["EXT_texture_avif", "skin.avif"],
    ])("falls back to the core image when the %s image is missing", async (extension, file) => {
      decodeImages();
      const loaded = await load(manifest(extension, file), ["scenes/skin.png"]);
      expect(firstMaterial(loaded.content).map?.image).toMatchObject({ type: "image/png" });
    });

    it("drops the texture only when every image is missing", async () => {
      decodeImages();
      const loaded = await load(manifest("EXT_texture_webp", "skin.webp"), []);
      expect(loaded.summary.triangles).toBe(1);
      expect(firstMaterial(loaded.content).map).toBeNull();
    });
  });

  it("keeps a GLB's own material and vertex colours", async () => {
    const binary = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0]);
    const json = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        materials: [{ pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] } }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, material: 0 }] }],
        buffers: [{ byteLength: binary.byteLength }],
        bufferViews: [
          { buffer: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 36 },
        ],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 3,
            type: "VEC3",
            min: [0, 0, 0],
            max: [2, 3, 0],
          },
          { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
        ],
      }),
    );
    const jsonLength = Math.ceil(json.byteLength / 4) * 4;
    const glb = new Uint8Array(12 + 8 + jsonLength + 8 + binary.byteLength);
    const view = new DataView(glb.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, glb.byteLength, true);
    view.setUint32(12, jsonLength, true);
    view.setUint32(16, 0x4e4f534a, true);
    glb.fill(0x20, 20, 20 + jsonLength);
    glb.set(json, 20);
    view.setUint32(20 + jsonLength, binary.byteLength, true);
    view.setUint32(24 + jsonLength, 0x004e4942, true);
    glb.set(new Uint8Array(binary.buffer), 28 + jsonLength);
    const loaded = await loadModel({ bytes: glb.buffer, format: "glb", path: null, signal });
    expect(loaded.summary).toMatchObject({ meshes: 1, triangles: 1, size: [2, 3, 0] });
    const material = firstMaterial(loaded.content);
    expect(material.color.getHexString()).toBe("0000ff");
    expect(material.vertexColors).toBe(true);
  });

  it("rejects a 3MF that expands past the archive limits", async () => {
    const bomb = await new JSZip()
      .file("3D/3dmodel.model", new Uint8Array(4 * 1024 * 1024))
      .generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    await expect(
      loadModel({ bytes: bomb, format: "3mf", path: null, signal }),
    ).rejects.toMatchObject({ code: "archive-expanded-too-large" });
  });
});
