interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Dev mode outputs ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot
 * parse it. Release builds strip it on their own.
 */
export default function stripImportMetaEnv(context: { readonly mode: string }) {
  return {
    name: "t3-strip-import-meta-env",
    options(options: BuildOptions) {
      if (context.mode !== "development") return null;
      return {
        ...options,
        transform: {
          ...options.transform,
          define: { ...options.transform?.define, "import.meta.env": "undefined" },
        },
      };
    },
  };
}
