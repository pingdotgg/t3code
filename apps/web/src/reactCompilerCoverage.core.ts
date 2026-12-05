export const webCompilerSourceFiles = (files: readonly string[]) =>
  files
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
    .filter((file) => !file.endsWith(".gen.ts"))
    .map((file) => `apps/web/src/${file.replaceAll("\\", "/")}`);
