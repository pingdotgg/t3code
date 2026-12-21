// oxlint-disable t3code/no-global-process-runtime -- This speech subprocess loads its own native library outside Effect.
const { createRequire, findPackageJSON } = await import("node:module");
const { dirname, join } = await import("node:path");
// oxlint-disable-next-line no-unused-vars -- The dictation and discovery scripts call this in the same process.
const loadSpeechModule = async (moduleUrl) => {
  let speech;
  if (moduleUrl) speech = await import(moduleUrl);
  else {
    const findPackage = (name, url) => {
      if (typeof findPackageJSON === "function") {
        const found = findPackageJSON(name, url);
        if (found) return found;
      }
      return createRequire(url).resolve(name + "/package.json");
    };
    const packagePath = findPackage("transcribe-cpp", baseUrl);
    if (!packagePath) throw new Error("The native speech package is unavailable.");
    speech = createRequire(packagePath)(join(dirname(packagePath), "dist/index.js"));
  }
  if (process.versions.electron && !process.env.TRANSCRIBE_LIBRARY) {
    const directory = speech.artifactDir();
    const unpacked = directory.replace(/\.asar([\\/])/g, ".asar.unpacked$1");
    // Koffi opens native libraries outside Electron's ASAR-aware filesystem.
    if (unpacked !== directory)
      process.env.TRANSCRIBE_LIBRARY = join(
        unpacked,
        process.platform === "win32"
          ? "transcribe.dll"
          : process.platform === "darwin"
            ? "libtranscribe.dylib"
            : "libtranscribe.so",
      );
  }
  return speech;
};
