import {
  Bone,
  BoxGeometry,
  Group,
  InstancedMesh,
  MeshStandardMaterial,
  Skeleton,
  SkinnedMesh,
} from "three";
import { describe, expect, it, vi } from "vite-plus/test";

import { disposeThreeObject } from "./disposeObject.ts";

describe("disposeThreeObject", () => {
  it("frees a shared skeleton's bone texture once and each instanced mesh's buffers", () => {
    const skeleton = new Skeleton([new Bone()]);
    skeleton.computeBoneTexture();
    const boneTexture = skeleton.boneTexture;
    const disposeSkeleton = vi.spyOn(skeleton, "dispose");
    const root = new Group();
    for (let index = 0; index < 2; index++) {
      const skinned = new SkinnedMesh(new BoxGeometry(), new MeshStandardMaterial());
      skinned.bind(skeleton);
      root.add(skinned);
    }
    const instanced = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 4);
    const released = vi.fn();
    instanced.addEventListener("dispose", released);
    root.add(instanced);

    const disposedBoneTexture = vi.fn();
    boneTexture?.addEventListener("dispose", disposedBoneTexture);
    disposeThreeObject(root);

    expect(disposeSkeleton).toHaveBeenCalledTimes(1);
    expect(disposedBoneTexture).toHaveBeenCalledTimes(1);
    expect(skeleton.boneTexture).toBeNull();
    // The renderer frees instanceMatrix and instanceColor when the mesh reports disposal.
    expect(released).toHaveBeenCalledTimes(1);
  });
});
