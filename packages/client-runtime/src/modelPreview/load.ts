// @effect-diagnostics globalFetch:off - Browser-only Three.js loaders own their requests without an Effect runtime.
import type { ModelPreviewKind } from "@t3tools/shared/filePreview";
import {
  Box3,
  type BufferGeometry,
  InstancedMesh,
  LoadingManager,
  type Material,
  Mesh,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshStandardMaterial,
  type Object3D,
  Texture,
  Vector3,
} from "three";

import { disposeThreeObject } from "../three/disposeObject.ts";
import { isZipError } from "../zip/zipError.ts";
import { unpackModelArchive } from "./archive.ts";
import { resolveModelCompanionPath } from "./companions.ts";
import { ModelPreviewError, isModelPreviewError } from "./error.ts";
import { MODEL_COMPANION_MAX_BYTES, MODEL_COMPANION_MAX_FILES, MODEL_MAX_BYTES } from "./limits.ts";

export { MODEL_MAX_BYTES } from "./limits.ts";

/**
 * Requests a workspace-relative companion file (`.bin`, `.mtl`, a texture). Resolves null when it
 * cannot be requested; the loader reads the body itself, charging it to the model's allowance.
 */
export type ModelCompanionReader = (path: string, signal: AbortSignal) => Promise<Response | null>;

/** Turns a 3MF's bytes into the uncompressed ZIP ThreeMFLoader reads; web runs it in a worker. */
export type ModelArchiveUnpacker = (
  bytes: ArrayBuffer,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

export interface ModelSummary {
  readonly format: ModelPreviewKind;
  readonly meshes: number;
  readonly triangles: number;
  /** Bounding box size along the file's own X, Y and Z axes, in its own units. */
  readonly size: readonly [number, number, number];
  /** How many millimetres one of the file's units is; null when the format has no units (OBJ). */
  readonly millimetresPerUnit: number | null;
}

export interface LoadedModel {
  readonly format: ModelPreviewKind;
  /** The file's own coordinate space; STL and 3MF are Z-up. */
  readonly content: Object3D;
  readonly summary: ModelSummary;
}

interface Companion {
  readonly path: string;
  readonly bytes: ArrayBuffer;
}

/**
 * Budgeted, de-duplicated companion reads confined to the workspace. Bytes are charged as they
 * arrive, so a response that runs past the allowance still spends it and stops later requests.
 */
function companionSource(
  reader: ModelCompanionReader | undefined,
  encoding: "uri" | "literal",
  signal: AbortSignal,
) {
  let remaining = MODEL_COMPANION_MAX_BYTES;
  let files = 0;
  const cache = new Map<string, Promise<Companion | null>>();
  const readBody = async (path: string): Promise<Companion | null> => {
    const response = await reader?.(path, signal);
    if (!response) return null;
    const body = response.body;
    if (!response.ok || !body || Number(response.headers.get("content-length")) > remaining) {
      await body?.cancel().catch(() => {});
      return null;
    }
    const stream = body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    try {
      while (true) {
        const { done, value } = await stream.read();
        if (done) break;
        remaining -= value.byteLength;
        if (remaining < 0) {
          remaining = 0;
          return null;
        }
        chunks.push(value);
      }
    } finally {
      await stream.cancel().catch(() => {});
    }
    return { path, bytes: await new Blob(chunks).arrayBuffer() };
  };
  return async (fromPath: string | null, reference: string): Promise<Companion | null> => {
    if (fromPath === null || !reader) return null;
    const path = resolveModelCompanionPath(fromPath, reference, encoding);
    if (path === null) return null;
    const cached = cache.get(path);
    if (cached) return cached;
    if (files >= MODEL_COMPANION_MAX_FILES || remaining <= 0) return null;
    files++;
    const read = readBody(path).catch(() => {
      signal.throwIfAborted();
      return null;
    });
    cache.set(path, read);
    return read;
  };
}

function decodeDataUri(uri: string): ArrayBuffer | null {
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const header = uri.slice("data:".length, comma);
  const payload = uri.slice(comma + 1).split("#", 1)[0] ?? "";
  try {
    if (/;\s*base64\s*$/i.test(header)) {
      const binary = atob(decodeURIComponent(payload));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      return bytes.buffer;
    }
    return new TextEncoder().encode(decodeURIComponent(payload)).buffer;
  } catch {
    return null;
  }
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  bmp: "image/bmp",
};

/** Object URLs handed to Three.js loaders, which the CSP allows where `data:` is not. */
function objectUrls() {
  const urls = new Set<string>();
  return {
    create(bytes: ArrayBuffer, path = "") {
      const type = IMAGE_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "";
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      urls.add(url);
      return url;
    },
    track(url: string) {
      urls.add(url);
    },
    revoke() {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    },
  };
}

/** A loading manager that fetches only object URLs and reports when started textures settle. */
function textureManager(urls: ReturnType<typeof objectUrls>) {
  let started = false;
  let resolveSettled = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const manager = new LoadingManager(resolveSettled, undefined, undefined);
  manager.onStart = () => {
    started = true;
  };
  manager.setURLModifier((url) => {
    if (!/^blob:/i.test(url)) throw new ModelPreviewError({ code: "model-invalid" });
    urls.track(url);
    return url;
  });
  return {
    manager,
    /** Textures decode asynchronously after parsing; the first frame must not show them blank. */
    async settle(signal: AbortSignal) {
      if (!started) return;
      signal.throwIfAborted();
      let onAbort = () => {};
      try {
        await Promise.race([
          settled,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

function meshMaterials(mesh: Mesh): Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

/** Waits for a parsed tree's textures, freeing the tree if that fails or is aborted. */
async function settleOrDispose(
  content: Object3D,
  textures: ReturnType<typeof textureManager>,
  signal: AbortSignal,
): Promise<Object3D> {
  try {
    await textures.settle(signal);
    signal.throwIfAborted();
    return content;
  } catch (cause) {
    disposeThreeObject(content);
    throw cause;
  }
}

/** Drops textures that failed to load, so a missing image renders untextured instead of black. */
function dropBrokenTextures(root: Object3D) {
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    for (const material of meshMaterials(object)) {
      const slots = material as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(slots)) {
        if (!(value instanceof Texture) || value.image) continue;
        value.dispose();
        slots[key] = null;
        material.needsUpdate = true;
      }
    }
  });
}

/** Lit Phong and Lambert materials ignore image-based lighting; studio lighting needs PBR. */
function toStandardMaterials(root: Object3D) {
  const converted = new Map<Material, MeshStandardMaterial>();
  const convert = (material: Material) => {
    if (!(material instanceof MeshPhongMaterial || material instanceof MeshLambertMaterial))
      return material;
    let standard = converted.get(material);
    if (!standard) {
      standard = new MeshStandardMaterial({
        name: material.name,
        color: material.color,
        map: material.map,
        vertexColors: material.vertexColors,
        opacity: material.opacity,
        transparent: material.transparent,
        alphaMap: material.alphaMap,
        alphaTest: material.alphaTest,
        side: material.side,
        emissive: material.emissive,
        emissiveMap: material.emissiveMap,
        normalMap: material.normalMap,
        bumpMap: material.bumpMap,
        bumpScale: material.bumpScale,
        flatShading: material.flatShading,
        roughness: 0.6,
        metalness: 0,
      });
      converted.set(material, standard);
    }
    return standard;
  };
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    object.material = Array.isArray(object.material)
      ? object.material.map(convert)
      : convert(object.material);
  });
  // The textures moved to the replacements.
  for (const material of converted.keys()) material.dispose();
}

const SOLID = [0x73, 0x6f, 0x6c, 0x69, 0x64];

async function parseStl(bytes: ArrayBuffer): Promise<Object3D> {
  const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
  if (bytes.byteLength < 84) throw new ModelPreviewError({ code: "model-invalid" });
  const view = new DataView(bytes);
  const binarySize = 84 + view.getUint32(80, true) * 50;
  // Matches STLLoader byte for byte: an exact binary size wins, then a lowercase `solid` within
  // the first five offsets means ASCII. Anything else is parsed as binary.
  const header = new Uint8Array(bytes, 0, 9);
  const ascii =
    binarySize !== bytes.byteLength &&
    [0, 1, 2, 3, 4].some((offset) => SOLID.every((byte, index) => header[offset + index] === byte));
  // A binary header's face count sizes the allocation, so it must fit in the bytes present.
  if (!ascii && binarySize > bytes.byteLength)
    throw new ModelPreviewError({ code: "model-invalid" });
  const geometry: BufferGeometry & { hasColors?: boolean; alpha?: number } = new STLLoader().parse(
    bytes,
  );
  geometry.computeVertexNormals();
  const colored = geometry.hasColors === true && geometry.hasAttribute("color");
  const alpha = colored ? (geometry.alpha ?? 1) : 1;
  return new Mesh(
    geometry,
    new MeshStandardMaterial({
      // Magics STL colours come per face; plain STL gets a neutral grey.
      color: colored ? 0xffffff : 0xb4b8bf,
      vertexColors: colored,
      opacity: alpha,
      transparent: alpha < 1,
      roughness: 0.6,
      metalness: 0,
    }),
  );
}

const MTL_TEXTURE_KEYS = [
  "map_kd",
  "map_ks",
  "map_ke",
  "norm",
  "map_bump",
  "bump",
  "disp",
  "map_d",
];

async function parseObj(
  bytes: ArrayBuffer,
  path: string | null,
  companions: ReturnType<typeof companionSource>,
  urls: ReturnType<typeof objectUrls>,
  signal: AbortSignal,
): Promise<Object3D> {
  const [{ OBJLoader }, { MTLLoader }] = await Promise.all([
    import("three/examples/jsm/loaders/OBJLoader.js"),
    import("three/examples/jsm/loaders/MTLLoader.js"),
  ]);
  const text = new TextDecoder().decode(bytes);
  const textures = textureManager(urls);
  const loader = new OBJLoader(textures.manager);
  const libraries: Companion[] = [];
  for (const [, line = ""] of text.matchAll(/^[ \t]*mtllib[ \t]+(.+?)[ \t]*$/gm)) {
    // One line may name several libraries, or one whose name has spaces.
    const whole = await companions(path, line);
    if (whole) libraries.push(whole);
    else {
      for (const name of line.split(/\s+/)) {
        const library = name ? await companions(path, name) : null;
        if (library) libraries.push(library);
      }
    }
    signal.throwIfAborted();
  }
  if (libraries.length > 0) {
    const mtl = new MTLLoader(textures.manager);
    const merged: Record<string, object> = {};
    for (const library of libraries) {
      const creator = mtl.parse(new TextDecoder().decode(library.bytes), "");
      for (const [name, info] of Object.entries(creator.materialsInfo)) {
        const slots = info as Record<string, unknown>;
        for (const key of MTL_TEXTURE_KEYS) {
          const value = slots[key];
          if (typeof value !== "string") continue;
          const { url } = creator.getTextureParams(value, {});
          // Each library's textures resolve beside that library.
          const texture = url ? await companions(library.path, url) : null;
          signal.throwIfAborted();
          if (texture) {
            slots[key] = value.slice(0, value.lastIndexOf(url)) + urls.create(texture.bytes, url);
          } else {
            delete slots[key];
          }
        }
        // The first library to define a material wins.
        if (!Object.hasOwn(merged, name)) merged[name] = info;
      }
    }
    const creator = mtl.parse("", "");
    creator.setMaterials(merged as typeof creator.materialsInfo);
    creator.preload();
    loader.setMaterials(creator);
  }
  return settleOrDispose(loader.parse(text), textures, signal);
}

async function parse3mf(
  bytes: ArrayBuffer,
  urls: ReturnType<typeof objectUrls>,
  unpackArchive: ModelArchiveUnpacker,
  signal: AbortSignal,
): Promise<{ content: Object3D; millimetresPerUnit: number }> {
  const { ThreeMFLoader } = await import("three/examples/jsm/loaders/3MFLoader.js");
  const archive = await unpackArchive(bytes, signal);
  signal.throwIfAborted();
  const millimetresPerUnit = await threeMfUnit(archive);
  const textures = textureManager(urls);
  const content = new ThreeMFLoader(textures.manager).parse(archive);
  return { content: await settleOrDispose(content, textures, signal), millimetresPerUnit };
}

const THREE_MF_UNITS: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

function parseXml(text: string) {
  return new DOMParser().parseFromString(text, "application/xml").documentElement;
}

const XML_START_TAG = /<[^\s/>!?]+(?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/y;

/** The root element's start tag, past the prolog's declaration, comments and doctype. */
function xmlRootStartTag(text: string): string | null {
  let at = 0;
  while (at < text.length) {
    at = text.indexOf("<", at);
    if (at < 0) return null;
    const skipTo = text.startsWith("<?", at)
      ? text.indexOf("?>", at) + 2
      : text.startsWith("<!--", at)
        ? text.indexOf("-->", at + 4) + 3
        : text.startsWith("<!", at)
          ? text.indexOf(">", at) + 1
          : null;
    if (skipTo === null) {
      XML_START_TAG.lastIndex = at;
      return XML_START_TAG.exec(text)?.[0] ?? null;
    }
    // A prolog part that does not close within the bytes read.
    if (skipTo <= at) return null;
    at = skipTo;
  }
  return null;
}

/** The root model part's declared unit, which ThreeMFLoader reads but does not apply. */
async function threeMfUnit(archive: ArrayBuffer): Promise<number> {
  const { unzipSync, strFromU8 } = await import("three/examples/jsm/libs/fflate.module.js");
  const bytes = new Uint8Array(archive);
  const entry = (name: string) => unzipSync(bytes, { filter: (file) => file.name === name })[name];
  const rels = entry("_rels/.rels");
  const relationship = rels
    ? Array.from(parseXml(strFromU8(rels)).getElementsByTagNameNS("*", "Relationship")).find(
        (element) => element.getAttribute("Type")?.endsWith("/3dmodel"),
      )
    : undefined;
  const target = relationship?.getAttribute("Target")?.replace(/^\//, "");
  const part = target ? entry(target) : undefined;
  // The unit sits on the root element, so only its start tag is parsed, not the whole mesh.
  const root = part ? xmlRootStartTag(strFromU8(part.subarray(0, 65_536))) : null;
  const unit = root ? parseXml(root.replace(/\/?>$/, "/>")).getAttribute("unit") : null;
  return THREE_MF_UNITS[unit ?? "millimeter"] ?? 1;
}

interface GltfManifest {
  scene?: unknown;
  scenes?: Array<{ nodes?: unknown[] }>;
  buffers?: Array<{ uri?: unknown }>;
  bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number }>;
  accessors?: Array<{
    bufferView?: unknown;
    sparse?: { indices?: { bufferView?: unknown }; values?: { bufferView?: unknown } };
  }>;
  meshes?: Array<{
    primitives?: Array<{
      attributes?: Record<string, unknown>;
      indices?: unknown;
      targets?: Array<Record<string, unknown>>;
      material?: unknown;
    }>;
  }>;
  skins?: Array<{ inverseBindMatrices?: unknown; joints?: unknown[] }>;
  nodes?: Array<{
    children?: unknown[];
    mesh?: unknown;
    skin?: unknown;
    extensions?: { EXT_mesh_gpu_instancing?: { attributes?: Record<string, unknown> } };
  }>;
  animations?: unknown;
  images?: Array<{ uri?: unknown; bufferView?: unknown }>;
  textures?: Array<{ source?: unknown; extensions?: Record<string, { source?: unknown }> }>;
  materials?: Array<Record<string, unknown>>;
}

const item = <T>(list: ReadonlyArray<T> | undefined, index: unknown) =>
  typeof index === "number" ? list?.[index] : undefined;

/** The accessors and materials the scene's nodes, their children and skin joints read. */
function sceneDependencies(manifest: GltfManifest, scene: { nodes?: unknown[] }) {
  const nodes = new Set<number>();
  const pending = [...(scene.nodes ?? [])];
  const accessors: unknown[] = [];
  const materials = new Set<unknown>();
  while (pending.length > 0) {
    const index = pending.pop();
    const node = item(manifest.nodes, index);
    if (typeof index !== "number" || !node || nodes.has(index)) continue;
    nodes.add(index);
    pending.push(...(node.children ?? []));
    const skin = item(manifest.skins, node.skin);
    if (skin) {
      pending.push(...(skin.joints ?? []));
      accessors.push(skin.inverseBindMatrices);
    }
    for (const primitive of item(manifest.meshes, node.mesh)?.primitives ?? []) {
      accessors.push(
        ...Object.values(primitive.attributes ?? {}),
        primitive.indices,
        ...(primitive.targets ?? []).flatMap((target) => Object.values(target)),
      );
      materials.add(primitive.material);
    }
    accessors.push(...Object.values(node.extensions?.EXT_mesh_gpu_instancing?.attributes ?? {}));
  }
  return {
    accessors,
    materials: [...materials].flatMap((index) => item(manifest.materials, index) ?? []),
  };
}

/** The buffer views an accessor reads. */
function accessorViews(manifest: GltfManifest, index: unknown): number[] {
  const accessor = item(manifest.accessors, index);
  return [
    accessor?.bufferView,
    accessor?.sparse?.indices?.bufferView,
    accessor?.sparse?.values?.bufferView,
  ].filter((view) => typeof view === "number");
}

/** Every texture a material's `*Texture` slots name. */
function materialTextures(node: unknown, into: Set<number>) {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    const index = (value as { index?: unknown } | null)?.index;
    if (key.endsWith("Texture") && typeof index === "number") into.add(index);
    else materialTextures(value, into);
  }
}

/** Alternative images GLTFLoader loads instead of a texture's core `source` when present. */
const GLTF_IMAGE_EXTENSIONS = ["EXT_texture_webp", "EXT_texture_avif"];

/**
 * Removes a texture's unavailable alternative images, so GLTFLoader falls back to an available
 * core image. False when the texture names images and none of them is available.
 */
function pruneTextureSources(
  texture: NonNullable<GltfManifest["textures"]>[number],
  missingImages: ReadonlySet<number>,
): boolean {
  const available = (source: unknown) => typeof source === "number" && !missingImages.has(source);
  let referenced = typeof texture.source === "number";
  let usable = available(texture.source);
  for (const name of GLTF_IMAGE_EXTENSIONS) {
    const source = texture.extensions?.[name]?.source;
    if (typeof source !== "number") continue;
    referenced = true;
    if (available(source)) usable = true;
    else if (texture.extensions) delete texture.extensions[name];
  }
  return usable || !referenced;
}

/** Removes every `*Texture` reference to a texture whose image is unavailable. */
function stripTextures(node: unknown, missing: ReadonlySet<number>) {
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    const index = (value as { index?: unknown } | null)?.index;
    if (key.endsWith("Texture") && typeof index === "number" && missing.has(index)) {
      delete record[key];
    } else {
      stripTextures(value, missing);
    }
  }
}

async function parseGltf(
  bytes: ArrayBuffer,
  path: string | null,
  companions: ReturnType<typeof companionSource>,
  urls: ReturnType<typeof objectUrls>,
  signal: AbortSignal,
): Promise<Object3D> {
  const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
  const textures = textureManager(urls);
  const read = async (uri: unknown) => {
    if (typeof uri !== "string") return null;
    if (/^data:/i.test(uri)) return decodeDataUri(uri);
    return (await companions(path, uri))?.bytes ?? null;
  };
  // External buffers go straight to their views, so no request leaves the loader for them.
  const buffers = new Map<number, ArrayBuffer>();
  const gltf = await new GLTFLoader(textures.manager)
    .register((parser) => ({
      name: "t3-workspace-companions",
      beforeRoot: async () => {
        const manifest: GltfManifest = parser.json;
        const displayed = item(manifest.scenes, manifest.scene ?? 0);
        if (!displayed) throw new ModelPreviewError({ code: "model-invalid" });
        // Only the displayed scene is built. Other scenes, and animations a still view never
        // plays, would decode buffers and textures that nothing displayed owns or frees.
        manifest.scenes = [displayed];
        manifest.scene = 0;
        delete manifest.animations;
        const used = sceneDependencies(manifest, displayed);
        const textureIndices = new Set<number>();
        for (const material of used.materials) materialTextures(material, textureIndices);
        const imageIndices = new Set<number>();
        for (const index of textureIndices) {
          const texture = manifest.textures?.[index];
          for (const source of [
            texture?.source,
            ...GLTF_IMAGE_EXTENSIONS.map((name) => texture?.extensions?.[name]?.source),
          ]) {
            if (typeof source === "number") imageIndices.add(source);
          }
        }
        const geometryViews = used.accessors.flatMap((index) => accessorViews(manifest, index));
        const imageViews = [...imageIndices].flatMap((index) => {
          const view = manifest.images?.[index]?.bufferView;
          return typeof view === "number" ? [view] : [];
        });
        // A GLB's own binary chunk has no URI and is never read here.
        const neededBuffers = new Set(
          [...geometryViews, ...imageViews].flatMap(
            (view) => manifest.bufferViews?.[view]?.buffer ?? [],
          ),
        );
        const missingBuffers = new Set<number>();
        for (const index of neededBuffers) {
          const uri = manifest.buffers?.[index]?.uri;
          if (uri === undefined) continue;
          const data = await read(uri);
          signal.throwIfAborted();
          if (data) buffers.set(index, data);
          else missingBuffers.add(index);
        }
        const viewMissing = (view: number) => {
          const buffer = manifest.bufferViews?.[view]?.buffer;
          return buffer !== undefined && missingBuffers.has(buffer);
        };
        // Geometry cannot do without its data; an image can, and only its texture is dropped.
        if (geometryViews.some(viewMissing))
          throw new ModelPreviewError({ code: "model-missing-data" });
        const missingImages = new Set<number>();
        for (const index of imageIndices) {
          const image = manifest.images?.[index];
          if (!image) continue;
          if (typeof image.bufferView === "number") {
            if (viewMissing(image.bufferView)) missingImages.add(index);
            continue;
          }
          if (image.uri === undefined) continue;
          const data = await read(image.uri);
          signal.throwIfAborted();
          if (data) image.uri = urls.create(data, String(image.uri));
          else missingImages.add(index);
        }
        const missingTextures = new Set<number>();
        for (const index of textureIndices) {
          const texture = manifest.textures?.[index];
          if (texture && !pruneTextureSources(texture, missingImages)) missingTextures.add(index);
        }
        if (missingTextures.size > 0) stripTextures(manifest.materials, missingTextures);
      },
      loadBufferView: (index: number) => {
        const manifest: GltfManifest = parser.json;
        const view = manifest.bufferViews?.[index];
        const data = view ? buffers.get(view.buffer) : undefined;
        if (!view || !data) return null;
        const start = view.byteOffset ?? 0;
        if (start + view.byteLength > data.byteLength)
          return Promise.reject(new ModelPreviewError({ code: "model-invalid" }));
        return Promise.resolve(data.slice(start, start + view.byteLength));
      },
    }))
    .parseAsync(bytes, "");
  if (!gltf.scene) throw new ModelPreviewError({ code: "model-invalid" });
  return gltf.scene;
}

function summarizeModel(
  format: ModelPreviewKind,
  content: Object3D,
  millimetresPerUnit: number | null,
): ModelSummary {
  let meshes = 0;
  let triangles = 0;
  content.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const geometry: BufferGeometry = object.geometry;
    const count = geometry.index?.count ?? geometry.getAttribute("position")?.count ?? 0;
    const instances = object instanceof InstancedMesh ? object.count : 1;
    meshes += instances;
    triangles += Math.floor(count / 3) * instances;
  });
  content.updateMatrixWorld(true);
  const size = new Box3().setFromObject(content).getSize(new Vector3());
  return { format, meshes, triangles, size: [size.x, size.y, size.z], millimetresPerUnit };
}

/**
 * Parses a model's bytes, with its workspace companions when `path` names it inside a workspace.
 * Rejects with a ModelPreviewError, a ZipError for a 3MF beyond the archive limits, or the
 * signal's reason; nothing it made outlives a rejection.
 */
export async function loadModel(input: {
  readonly bytes: ArrayBuffer;
  readonly format: ModelPreviewKind;
  /** Workspace-relative path of the model; null for chat attachments, which have no companions. */
  readonly path: string | null;
  readonly readCompanion?: ModelCompanionReader | undefined;
  readonly unpackArchive?: ModelArchiveUnpacker | undefined;
  readonly signal: AbortSignal;
}): Promise<LoadedModel> {
  const { bytes, format, signal } = input;
  signal.throwIfAborted();
  if (bytes.byteLength > MODEL_MAX_BYTES) throw new ModelPreviewError({ code: "model-too-large" });
  const urls = objectUrls();
  const companions = companionSource(
    input.readCompanion,
    format === "gltf" || format === "glb" ? "uri" : "literal",
    signal,
  );
  let content: Object3D | undefined;
  try {
    let millimetresPerUnit: number | null;
    if (format === "3mf") {
      const parsed = await parse3mf(bytes, urls, input.unpackArchive ?? unpackModelArchive, signal);
      content = parsed.content;
      millimetresPerUnit = parsed.millimetresPerUnit;
    } else {
      content =
        format === "stl"
          ? await parseStl(bytes)
          : format === "obj"
            ? await parseObj(bytes, input.path, companions, urls, signal)
            : await parseGltf(bytes, input.path, companions, urls, signal);
      // glTF is in metres; STL is conventionally millimetres; OBJ has no units.
      millimetresPerUnit = format === "obj" ? null : format === "stl" ? 1 : 1000;
    }
    signal.throwIfAborted();
    dropBrokenTextures(content);
    toStandardMaterials(content);
    const summary = summarizeModel(format, content, millimetresPerUnit);
    if (!summary.size.every((value) => Number.isFinite(value)) || summary.triangles === 0)
      throw new ModelPreviewError({ code: "model-invalid" });
    return { format, content, summary };
  } catch (cause) {
    if (content) disposeThreeObject(content);
    signal.throwIfAborted();
    if (isModelPreviewError(cause) || isZipError(cause)) throw cause;
    throw new ModelPreviewError({ code: "model-invalid" });
  } finally {
    urls.revoke();
  }
}
