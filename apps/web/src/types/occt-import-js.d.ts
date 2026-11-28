declare module "occt-import-js" {
  interface OcctMesh {
    readonly attributes: {
      readonly position: { readonly array: number[] };
      readonly normal?: { readonly array: number[] };
    };
    readonly index: { readonly array: number[] };
    readonly color?: [number, number, number];
  }
  interface OcctResult {
    readonly success: boolean;
    readonly meshes: OcctMesh[];
  }
  interface OcctModule {
    ReadStepFile(data: Uint8Array): OcctResult;
  }
  export default function init(options?: {
    locateFile?: (path: string) => string;
  }): Promise<OcctModule>;
}
