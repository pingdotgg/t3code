import { describe, expect, it } from "vite-plus/test";

import { fetchModel } from "./modelLoader";

const triangle = (scale: number) => new Float32Array([0, 0, 0, scale, 0, 0, 0, scale, 0]);

/** A glTF whose only buffer is the external `part.bin` beside it. */
function gltfUrl(scale: number) {
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: "part.bin", byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [scale, scale, 0],
      },
    ],
  });
  return URL.createObjectURL(new Blob([json], { type: "model/gltf+json" }));
}

async function revisionWith(bin: Float32Array, src = gltfUrl(1)) {
  const { model, revision } = await fetchModel({
    src,
    format: "gltf",
    path: "scenes/part.gltf",
    readCompanion: async (path) =>
      path === "scenes/part.bin" ? new Response(bin.slice().buffer) : null,
    signal: new AbortController().signal,
  });
  expect(model.summary.triangles).toBe(1);
  return revision;
}

describe("fetchModel", () => {
  it("gives a glTF a new revision when only its external .bin changes", async () => {
    const src = gltfUrl(1);
    const first = await revisionWith(triangle(1), src);
    expect(await revisionWith(triangle(1), src)).toBe(first);
    expect(await revisionWith(triangle(2), src)).not.toBe(first);
  });
});
