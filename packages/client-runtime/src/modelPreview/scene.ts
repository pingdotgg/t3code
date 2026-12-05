import {
  Box3,
  Color,
  DirectionalLight,
  DoubleSide,
  GridHelper,
  Group,
  type Material,
  Matrix3,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  type Object3D,
  PerspectiveCamera,
  PMREMGenerator,
  Raycaster,
  Scene,
  Spherical,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

import { disposeThreeObject } from "../three/disposeObject.ts";
import type { ModelCameraView, Vec3 } from "./annotations.ts";
import { ModelPreviewError } from "./error.ts";
import type { LoadedModel, ModelSummary } from "./load.ts";

export type ModelShading = "shaded" | "clay" | "wireframe";
export type ModelViewPreset = "iso" | "front" | "back" | "left" | "right" | "top";

export const MODEL_VIEW_PRESETS: ReadonlyArray<ModelViewPreset> = [
  "iso",
  "front",
  "back",
  "left",
  "right",
  "top",
];

const PRESET_DIRECTIONS: Record<ModelViewPreset, readonly [number, number, number]> = {
  iso: [1, 0.8, 1],
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  // A hair of depth keeps OrbitControls' up vector defined when looking straight down.
  top: [0, 1, 0.0001],
};

/** A grid step of 1, 2 or 5 times a power of ten, so its lines land on round numbers. */
function modelGridStep(extent: number): number {
  const raw = Math.max(extent, 1e-6) / 8;
  const power = 10 ** Math.floor(Math.log10(raw));
  const scaled = raw / power;
  return (scaled < 1.5 ? 1 : scaled < 3.5 ? 2 : scaled < 7.5 ? 5 : 10) * power;
}

/** Three.js cannot parse every CSS colour a theme uses (`oklch()`), but a canvas can. */
function cssColor(value: string): Color {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) return new Color(0x808080);
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red = 128, green = 128, blue = 128] = context.getImageData(0, 0, 1, 1).data;
  return new Color().setRGB(red / 255, green / 255, blue / 255, "srgb");
}

/** A surface hit in the model's own coordinates, with the normal of the face it landed on. */
export interface ModelSurfacePoint {
  readonly point: Vec3;
  readonly normal: Vec3;
}

/** A pin as the capture draws it. */
export interface ModelCapturePin {
  readonly number: number;
  readonly point: Vec3;
  readonly normal: Vec3;
}

/** A PNG of the model alone: the floor grid is hidden and empty space is transparent. */
export interface ModelCapture {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

const CAPTURE_MAX_EDGE = 2048;
const CAPTURE_PIN_RADIUS = 8;
const CAPTURE_PADDING = 16;

const toVec3 = (vector: Vector3): Vec3 => [vector.x, vector.y, vector.z];

/**
 * One model on one canvas with studio lighting. It renders only when something changes (camera,
 * size, shading, grid, visibility), never in an idle loop, and frees every GPU resource on dispose.
 */
export class ModelScene {
  readonly summary: ModelSummary;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(35, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly content: Object3D;
  private readonly container: HTMLElement;
  private readonly radius: number;
  private readonly grid: GridHelper;
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly clay = new MeshStandardMaterial({
    color: 0xc2c2c2,
    roughness: 0.85,
    metalness: 0,
    side: DoubleSide,
  });
  private readonly wire = new MeshBasicMaterial({
    wireframe: true,
    transparent: true,
    opacity: 0.6,
  });
  private readonly environment: ReturnType<PMREMGenerator["fromScene"]>;
  private readonly resizeObserver: ResizeObserver;
  private readonly visibilityObserver: IntersectionObserver;
  private visible = true;
  /** Whether the camera still frames the model from a preset or Fit, until the user moves it. */
  private framed = false;
  private currentShading: ModelShading = "shaded";
  private frame: number | null = null;
  private disposed = false;
  private readonly renderListeners = new Set<() => void>();
  /** Turns model-space normals into scene space: the inverse transpose of the model's matrix. */
  private readonly normalMatrix = new Matrix3();
  private readonly raycaster = new Raycaster();

  private constructor(container: HTMLElement, model: LoadedModel, renderer: WebGLRenderer) {
    this.container = container;
    this.renderer = renderer;
    this.content = model.content;
    this.summary = model.summary;
    const frame = new Group();
    // STL and 3MF are Z-up; glTF and OBJ are Y-up like three.js.
    if (model.format === "stl" || model.format === "3mf") this.content.rotation.x = -Math.PI / 2;
    frame.add(this.content);
    frame.updateMatrixWorld(true);
    const bounds = new Box3().setFromObject(frame);
    frame.position.sub(bounds.getCenter(new Vector3()));
    const size = bounds.getSize(new Vector3());
    this.radius = Math.max(size.length() / 2, 1e-3);
    this.scene.add(frame);
    frame.updateMatrixWorld(true);
    this.normalMatrix.getNormalMatrix(this.content.matrixWorld);
    this.content.traverse((object) => {
      if (object instanceof Mesh) this.originals.set(object, object.material);
    });

    const step = modelGridStep(Math.max(size.x, size.z, this.radius));
    const half = Math.ceil((this.radius * 2.5) / step) * step;
    this.grid = new GridHelper(half * 2, Math.min(200, Math.round((half * 2) / step)));
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.13;
    this.grid.material.depthWrite = false;
    this.grid.position.y = -size.y / 2;
    this.scene.add(this.grid);

    renderer.toneMapping = NeutralToneMapping;
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    this.environment = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    this.scene.environment = this.environment.texture;
    this.scene.environmentIntensity = 0.9;
    const key = new DirectionalLight(0xffffff, 1.2);
    key.position.set(1, 2, 3);
    this.camera.add(key);
    this.scene.add(this.camera);

    Object.assign(renderer.domElement.style, {
      display: "block",
      width: "100%",
      height: "100%",
      touchAction: "none",
      outline: "none",
    });
    container.append(renderer.domElement);

    this.camera.near = this.radius / 100;
    this.camera.far = this.radius * 100;
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.addEventListener("change", this.requestRender);
    this.controls.addEventListener("start", this.releaseFraming);
    this.resize();
    this.setPreset("iso");

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.visibilityObserver = new IntersectionObserver(([entry]) => {
      this.visible = entry?.isIntersecting ?? true;
      if (this.visible) this.requestRender();
    });
    this.visibilityObserver.observe(container);
  }

  /** Mounts a loaded model, taking ownership of it even when WebGL is unavailable. */
  static mount(container: HTMLElement, model: LoadedModel): ModelScene {
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: false });
    } catch {
      disposeThreeObject(model.content);
      throw new ModelPreviewError({ code: "model-webgl-unavailable" });
    }
    try {
      return new ModelScene(container, model, renderer);
    } catch (cause) {
      disposeThreeObject(model.content);
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      throw cause;
    }
  }

  requestRender = () => {
    if (this.disposed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (!this.visible || this.disposed) return;
      this.renderer.render(this.scene, this.camera);
      for (const listener of this.renderListeners) listener();
    });
  };

  /** Runs after every frame, so overlays can follow the camera without a React render. */
  onRender(listener: () => void): () => void {
    this.renderListeners.add(listener);
    return () => this.renderListeners.delete(listener);
  }

  private releaseFraming = () => {
    this.framed = false;
  };

  private resize() {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    // A narrower pane needs a farther camera to keep showing the whole model.
    if (this.framed) this.setPreset("fit");
    else this.requestRender();
  }

  get shading(): ModelShading {
    return this.currentShading;
  }

  get gridVisible(): boolean {
    return this.grid.visible;
  }

  /** The camera's position and orbit target, in scene coordinates. */
  get view(): { readonly position: Vector3; readonly target: Vector3 } {
    return { position: this.camera.position.clone(), target: this.controls.target.clone() };
  }

  /** The camera as a `#view=` link saves it. */
  get cameraView(): ModelCameraView {
    return { position: toVec3(this.camera.position), target: toVec3(this.controls.target) };
  }

  /** Puts the camera exactly where a saved view had it. */
  setView(view: ModelCameraView) {
    this.camera.position.set(...view.position);
    this.controls.target.set(...view.target);
    const distance = this.camera.position.distanceTo(this.controls.target);
    this.camera.far = Math.max(this.radius * 100, distance * 4);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    // The controls round-trip the offset through spherical coordinates; keep the saved numbers.
    this.camera.position.set(...view.position);
    this.camera.lookAt(this.controls.target);
    this.framed = false;
    this.requestRender();
  }

  /** The model surface under a viewport point, or null over empty space or the grid. */
  pick(clientX: number, clientY: number): ModelSurfacePoint | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const pointer = new Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(pointer, this.camera);
    const hit = this.raycaster
      .intersectObject(this.content, true)
      .find((candidate) => candidate.face && candidate.object instanceof Mesh);
    if (!hit?.face) return null;
    const worldNormal = hit.face.normal
      .clone()
      .applyMatrix3(new Matrix3().getNormalMatrix(hit.object.matrixWorld))
      .normalize();
    // A double-sided face can be hit from behind; its pin should face the viewer.
    if (worldNormal.dot(this.raycaster.ray.direction) > 0) worldNormal.negate();
    const toModel = new Matrix3().getNormalMatrix(this.content.matrixWorld.clone().invert());
    return {
      point: toVec3(this.content.worldToLocal(hit.point.clone())),
      normal: toVec3(worldNormal.applyMatrix3(toModel).normalize()),
    };
  }

  /**
   * Where a model-space point lands in the viewport, in CSS pixels, and whether its surface faces
   * the camera. Null when the point is behind the camera.
   */
  project(point: Vec3, normal: Vec3): { x: number; y: number; facing: boolean } | null {
    const world = this.content.localToWorld(new Vector3(...point));
    const worldNormal = new Vector3(...normal).applyMatrix3(this.normalMatrix);
    const facing = worldNormal.dot(this.camera.position.clone().sub(world)) > 0;
    const ndc = world.project(this.camera);
    if (ndc.z > 1) return null;
    const { clientWidth: width, clientHeight: height } = this.container;
    return { x: ((ndc.x + 1) / 2) * width, y: ((1 - ndc.y) / 2) * height, facing };
  }

  /**
   * The current view as a transparent PNG cropped to the model, with numbered pins drawn on it.
   * The floor grid is always left out, even while the viewport shows it.
   */
  capture(pins: ReadonlyArray<ModelCapturePin>, pinColor: string): ModelCapture | null {
    const source = this.renderer.domElement;
    const gridVisible = this.grid.visible;
    this.grid.visible = false;
    this.renderer.render(this.scene, this.camera);
    this.grid.visible = gridVisible;
    const full = document.createElement("canvas");
    full.width = source.width;
    full.height = source.height;
    const fullContext = full.getContext("2d", { willReadFrequently: true });
    // The drawing buffer is only readable in the task that rendered it.
    fullContext?.drawImage(source, 0, 0);
    this.requestRender();
    if (!fullContext || full.width === 0 || full.height === 0) return null;

    const scale = full.width / Math.max(1, this.container.clientWidth);
    const pixels = fullContext.getImageData(0, 0, full.width, full.height).data;
    let left = full.width;
    let top = full.height;
    let right = -1;
    let bottom = -1;
    for (let y = 0; y < full.height; y++) {
      for (let x = 0; x < full.width; x++) {
        if (pixels[(y * full.width + x) * 4 + 3] === 0) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    const placed = pins.flatMap((pin) => {
      const at = this.project(pin.point, pin.normal);
      return at
        ? [{ number: pin.number, x: at.x * scale, y: at.y * scale, facing: at.facing }]
        : [];
    });
    for (const pin of placed) {
      const radius = CAPTURE_PIN_RADIUS * scale;
      left = Math.min(left, pin.x - radius);
      right = Math.max(right, pin.x + radius);
      top = Math.min(top, pin.y - radius);
      bottom = Math.max(bottom, pin.y + radius);
    }
    if (right < left || bottom < top) return null;
    const padding = CAPTURE_PADDING * scale;
    left = Math.max(0, Math.floor(left - padding));
    top = Math.max(0, Math.floor(top - padding));
    right = Math.min(full.width, Math.ceil(right + padding));
    bottom = Math.min(full.height, Math.ceil(bottom + padding));
    const fit = Math.min(1, CAPTURE_MAX_EDGE / Math.max(right - left, bottom - top));

    const output = document.createElement("canvas");
    output.width = Math.max(1, Math.round((right - left) * fit));
    output.height = Math.max(1, Math.round((bottom - top) * fit));
    const context = output.getContext("2d");
    if (!context) return null;
    context.drawImage(
      full,
      left,
      top,
      right - left,
      bottom - top,
      0,
      0,
      output.width,
      output.height,
    );
    const pinScale = scale * fit;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.font = `${11 * pinScale}px "JetBrains Mono", ui-monospace, monospace`;
    for (const pin of placed) {
      const x = (pin.x - left) * fit;
      const y = (pin.y - top) * fit;
      // As in the viewport, a pin on a face turned away shows through the model faintly.
      context.globalAlpha = pin.facing ? 1 : 0.45;
      context.beginPath();
      context.arc(x, y, CAPTURE_PIN_RADIUS * pinScale, 0, Math.PI * 2);
      context.fillStyle = pinColor;
      context.fill();
      context.lineWidth = 1.5 * pinScale;
      context.strokeStyle = "#ffffff";
      context.stroke();
      context.fillStyle = "#ffffff";
      context.fillText(String(pin.number), x, y + 0.5 * pinScale);
    }
    return { dataUrl: output.toDataURL("image/png"), width: output.width, height: output.height };
  }

  /** Frames the whole model from a preset direction, or from the current one for "fit". */
  setPreset(preset: ModelViewPreset | "fit") {
    const direction =
      preset === "fit"
        ? this.camera.position.clone().sub(this.controls.target)
        : new Vector3(...PRESET_DIRECTIONS[preset]);
    if (direction.lengthSq() === 0) direction.set(...PRESET_DIRECTIONS.iso);
    const vertical = (this.camera.fov * Math.PI) / 360;
    const horizontal = Math.atan(Math.tan(vertical) * this.camera.aspect);
    const distance = (this.radius / Math.sin(Math.min(vertical, horizontal))) * 1.05;
    this.camera.far = Math.max(this.radius * 100, distance * 4);
    this.camera.updateProjectionMatrix();
    this.controls.target.set(0, 0, 0);
    this.camera.position.copy(direction.normalize().multiplyScalar(distance));
    this.controls.update();
    this.framed = true;
    this.requestRender();
  }

  /** Turns the camera around its target, in radians; keyboard orbiting uses it. */
  orbit(azimuth: number, polar: number) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const spherical = new Spherical().setFromVector3(offset);
    spherical.theta += azimuth;
    spherical.phi = Math.min(Math.PI - 1e-3, Math.max(1e-3, spherical.phi + polar));
    this.camera.position.copy(this.controls.target).add(new Vector3().setFromSpherical(spherical));
    this.controls.update();
    this.framed = false;
    this.requestRender();
  }

  /** Moves the camera toward (`factor` < 1) or away from its target. */
  zoom(factor: number) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const length = Math.min(
      this.radius * 50,
      Math.max(this.radius * 0.05, offset.length() * factor),
    );
    this.camera.position.copy(this.controls.target).add(offset.setLength(length));
    this.controls.update();
    this.framed = false;
    this.requestRender();
  }

  setShading(shading: ModelShading) {
    this.currentShading = shading;
    for (const [mesh, original] of this.originals) {
      const override = shading === "clay" ? this.clay : shading === "wireframe" ? this.wire : null;
      mesh.material = !override
        ? original
        : Array.isArray(original)
          ? original.map(() => override)
          : override;
    }
    this.requestRender();
  }

  setGridVisible(visible: boolean) {
    this.grid.visible = visible;
    this.requestRender();
  }

  /** Colours the floor grid and wireframe from the theme's foreground, so both read on any theme. */
  setThemeColor(color: string) {
    const parsed = cssColor(color);
    this.wire.color.copy(parsed);
    // GridHelper colours its lines per vertex; one material colour follows the theme instead.
    this.grid.material.color.copy(parsed);
    this.grid.material.vertexColors = false;
    this.grid.material.needsUpdate = true;
    this.requestRender();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.renderListeners.clear();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.visibilityObserver.disconnect();
    this.controls.removeEventListener("change", this.requestRender);
    this.controls.removeEventListener("start", this.releaseFraming);
    this.controls.dispose();
    this.setShading("shaded");
    disposeThreeObject(this.scene);
    this.scene.clear();
    this.clay.dispose();
    this.wire.dispose();
    this.environment.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
