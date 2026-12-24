export interface SavedSvgInput {
  readonly read: () => Promise<string | undefined>;
  readonly write: (svg: string) => Promise<void>;
  readonly download: () => Promise<string>;
  readonly rasterize: (svg: string) => Promise<ArrayBuffer>;
}

/**
 * The raster of an SVG that is kept as a file: the saved copy is drawn without waiting for the
 * network, and the download only replaces the file for the next app start.
 */
export async function loadSavedSvg(input: SavedSvgInput): Promise<ArrayBuffer> {
  const saved = await input.read().catch(() => undefined);
  const fresh = input.download();
  void fresh.then((svg) => (svg === saved ? undefined : input.write(svg))).catch(() => undefined);
  if (saved !== undefined) {
    try {
      return await input.rasterize(saved);
    } catch {
      // A file that lost its content is replaced by the download.
    }
  }
  return input.rasterize(await fresh);
}
