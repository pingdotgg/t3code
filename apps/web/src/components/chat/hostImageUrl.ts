import { createContext } from "react";

/**
 * Where markdown loads an image file on the host by its absolute path, when the page has no
 * environment to ask. The guest page sets it to its own route.
 */
export const HostImageUrlContext = createContext<
  ((path: string, copy: string | undefined) => string) | null
>(null);

/**
 * The pictures saved with the Markdown being shown, by name. A notebook cell keeps the ones pasted
 * into it and refers to them as `attachment:name`.
 */
export const AttachedImagesContext = createContext<ReadonlyMap<string, string> | null>(null);
