// Stands in for @openuidev/devtools (see the alias in vite.config.ts), which react-lang imports
// in development to mount an Inspect widget that loads code from a CDN.
export const OPENUI_DEVTOOLS_STUB = true;

export function OpenUIDevtools(): null {
  return null;
}
