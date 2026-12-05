/** A closed box as binary STL, `size` millimetres on each side, centred on the origin. */
export function cubeStl(size = 20, name = "cube.stl") {
  const h = size / 2;
  const corners = [
    [-h, -h, -h],
    [h, -h, -h],
    [h, h, -h],
    [-h, h, -h],
    [-h, -h, h],
    [h, -h, h],
    [h, h, h],
    [-h, h, h],
  ];
  const faces = [
    [0, 2, 1, 0, 3, 2],
    [4, 5, 6, 4, 6, 7],
    [0, 1, 5, 0, 5, 4],
    [2, 3, 7, 2, 7, 6],
    [1, 2, 6, 1, 6, 5],
    [0, 4, 7, 0, 7, 3],
  ].flatMap((face) => [face.slice(0, 3), face.slice(3)]);
  const bytes = new ArrayBuffer(84 + faces.length * 50);
  const view = new DataView(bytes);
  view.setUint32(80, faces.length, true);
  faces.forEach((triangle, index) => {
    triangle.forEach((corner, vertex) =>
      corners[corner]!.forEach((value, axis) =>
        view.setFloat32(84 + index * 50 + 12 + vertex * 12 + axis * 4, value, true),
      ),
    );
  });
  return new File([bytes], name);
}

/** A one-triangle glTF whose vertices live in the external `part.bin` beside it. */
export function externalBinGltf(name = "part.gltf") {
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
        max: [1, 1, 0],
      },
    ],
  });
  return new File([json], name, { type: "model/gltf+json" });
}

/** The `part.bin` of `externalBinGltf`: one triangle `scale` units across. */
export function triangleBin(scale: number) {
  return new File([new Float32Array([0, 0, 0, scale, 0, 0, 0, scale, 0]).buffer], "part.bin");
}
