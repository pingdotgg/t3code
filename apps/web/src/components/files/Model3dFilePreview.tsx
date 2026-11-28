import { useEffect, useRef, useState } from "react";
import { T } from "gt-react";
import * as THREE from "three";
import { TrackballControls } from "three/addons/controls/TrackballControls.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import wasmUrl from "occt-import-js/dist/occt-import-js.wasm?url";
import { observeResize } from "~/lib/observeResize";

const loadModel = async (args: {
  readonly bytes: Uint8Array;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly root: THREE.Group;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: TrackballControls;
  readonly invalidate: () => void;
}) => {
  const { bytes, name, mimeType, root, camera, controls, invalidate } = args;
  if (/\.stl$/i.test(name) || /^(model\/stl|application\/sla)$/i.test(mimeType ?? "")) {
    const geometry = new STLLoader().parse(bytes.slice().buffer);
    geometry.computeVertexNormals();
    root.add(
      new THREE.Mesh(
        geometry,
        new THREE.MeshStandardMaterial({ color: 0x75a9d8, metalness: 0.1, roughness: 0.7 }),
      ),
    );
  } else {
    const imported = await import("occt-import-js");
    const factory =
      typeof imported === "function"
        ? imported
        : typeof imported.default === "function"
          ? imported.default
          : (imported.default as { readonly default?: typeof imported.default }).default;
    if (typeof factory !== "function") throw new Error("The STEP parser could not be loaded.");
    const occt = await factory({ locateFile: () => wasmUrl });
    const result = occt.ReadStepFile(bytes);
    if (!result.success) throw new Error("The STEP model could not be parsed.");
    for (const mesh of result.meshes) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(mesh.attributes.position.array, 3),
      );
      if (mesh.attributes.normal)
        geometry.setAttribute(
          "normal",
          new THREE.Float32BufferAttribute(mesh.attributes.normal.array, 3),
        );
      geometry.setIndex(mesh.index.array);
      root.add(
        new THREE.Mesh(
          geometry,
          new THREE.MeshStandardMaterial({
            color: new THREE.Color(...(mesh.color ?? [0.55, 0.65, 0.8])),
          }),
        ),
      );
    }
  }
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  root.position.sub(center);
  camera.position.set(0, 0, Math.max(size.x, size.y, size.z) * 2.2 || 2);
  controls.target.set(0, 0, 0);
  controls.update();
  invalidate();
};

export default function Model3dFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the WebGL canvas and controls lifecycle while mounted
  useEffect(() => {
    const container = canvasHost.current;
    if (!container) return;
    setLoading(true);
    setError(null);
    let disposed = false;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x111318);
    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);
    camera.position.set(2, 2, 2);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.replaceChildren(renderer.domElement);
    const controls = new TrackballControls(camera, renderer.domElement);
    controls.staticMoving = false;
    controls.dynamicDampingFactor = 0.15;
    controls.rotateSpeed = 2;
    controls.zoomSpeed = 1.2;
    controls.panSpeed = 0.6;
    controls.minDistance = 0;
    controls.maxDistance = Infinity;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x303040, 2));
    const key = new THREE.DirectionalLight(0xffffff, 2);
    key.position.set(3, 5, 4);
    scene.add(key);
    const root = new THREE.Group();
    scene.add(root);
    const resize = () => {
      const width = container.clientWidth || 1;
      const height = container.clientHeight || 1;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      controls.handleResize();
    };
    const stopObserving = observeResize(container, resize);
    resize();
    let frame = 0;
    const render = () => {
      frame = 0;
      controls.update();
      renderer.render(scene, camera);
    };
    const invalidate = () => {
      if (frame === 0) frame = requestAnimationFrame(render);
    };
    controls.addEventListener("change", invalidate);
    const invalidateInteraction = () => invalidate();
    renderer.domElement.addEventListener("pointermove", invalidateInteraction);
    renderer.domElement.addEventListener("wheel", invalidateInteraction);
    render();
    const load = async () => {
      const response = await fetch(props.src);
      if (!response.ok) throw new Error("The 3D model could not be downloaded.");
      const bytes = new Uint8Array(await response.arrayBuffer());
      await loadModel({
        bytes,
        name: props.name,
        mimeType: props.mimeType,
        root,
        camera,
        controls,
        invalidate,
      });
      if (!disposed) setLoading(false);
    };
    void load().catch((cause) => {
      if (!disposed) {
        setLoading(false);
        setError(cause instanceof Error ? cause.message : "The 3D model could not be loaded."); // oxlint-disable-line t3code/no-untranslated-copy -- parser failure detail
      }
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      stopObserving();
      controls.dispose();
      controls.removeEventListener("change", invalidate);
      renderer.domElement.removeEventListener("pointermove", invalidateInteraction);
      renderer.domElement.removeEventListener("wheel", invalidateInteraction);
      root.traverse((object) => {
        if (object instanceof THREE.Mesh) {
          object.geometry.dispose();
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          for (const material of materials) material.dispose();
        }
      });
      renderer.dispose();
    };
  }, [props.mimeType, props.name, props.src]);

  return (
    <div
      ref={host}
      className="relative min-h-0 flex-1 overflow-hidden"
      // oxlint-disable-next-line t3code/no-untranslated-copy -- accessible label includes the file name
      aria-label={`${props.name} 3D preview`}
    >
      <div ref={canvasHost} className="absolute inset-0" />
      {loading && !error ? (
        <div
          role="status"
          className="absolute inset-0 flex items-center justify-center p-6 text-sm text-muted-foreground"
        >
          <T>Loading 3D preview…</T>
        </div>
      ) : null}
      {error ? (
        <div
          role="alert"
          className="absolute inset-0 flex items-center justify-center p-6 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}
