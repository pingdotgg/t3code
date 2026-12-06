import {
  InstancedMesh,
  Line,
  Mesh,
  Points,
  SkinnedMesh,
  Texture,
  type Material,
  type Object3D,
  type Skeleton,
} from "three";

/** Disposes resources owned by a Three.js object tree, including line helpers. */
export function disposeThreeObject(root: Object3D) {
  const geometries = new Set<Mesh["geometry"]>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();
  const instanced: InstancedMesh[] = [];
  root.traverse((object) => {
    if (!(object instanceof Mesh || object instanceof Line || object instanceof Points)) return;
    // A skeleton owns its bone texture; an instanced mesh, its instance buffers.
    if (object instanceof SkinnedMesh) skeletons.add(object.skeleton);
    if (object instanceof InstancedMesh) instanced.push(object);
    geometries.add(object.geometry);
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      materials.add(material);
    }
  });
  for (const geometry of geometries) geometry.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
  for (const mesh of instanced) mesh.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(value);
    }
    material.dispose();
  }
  const images = new Set<ImageBitmap>();
  for (const texture of textures) {
    texture.dispose();
    if (typeof ImageBitmap !== "undefined" && texture.image instanceof ImageBitmap)
      images.add(texture.image);
  }
  for (const image of images) image.close();
}
