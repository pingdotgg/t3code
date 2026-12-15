declare module "*.css" {
  const css: string;
  export default css;
}

declare module "*.client.js" {
  const script: string;
  export default script;
}

declare module "*.png" {
  const png: ArrayBuffer;
  export default png;
}
