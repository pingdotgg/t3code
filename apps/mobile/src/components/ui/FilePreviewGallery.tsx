import { createContext, useContext, type ReactNode } from "react";
import type { FilePreviewItem, FilePreviewSource } from "./FilePreviewModal.types";
import { filePreviewGallery } from "../../lib/filePreviewGallery";

const EMPTY_GALLERY: readonly FilePreviewItem[] = [];

export type FilePreviewGalleryValue =
  | readonly FilePreviewItem[]
  | (() => readonly FilePreviewItem[]);

export const FilePreviewGallery = createContext<readonly FilePreviewItem[]>(EMPTY_GALLERY);

export const LazyFilePreviewGallery = createContext<(() => readonly FilePreviewItem[]) | null>(
  null,
);

export function FilePreviewGalleryProvider(props: {
  readonly value: FilePreviewGalleryValue;
  readonly children: ReactNode;
}) {
  const isLazy = typeof props.value === "function";
  return (
    <FilePreviewGallery value={isLazy ? EMPTY_GALLERY : props.value}>
      <LazyFilePreviewGallery value={isLazy ? props.value : null}>
        {props.children}
      </LazyFilePreviewGallery>
    </FilePreviewGallery>
  );
}

export function useResolveFilePreviewGallery(): () => readonly FilePreviewItem[] {
  const staticGroup = useContext(FilePreviewGallery);
  const lazyGroup = useContext(LazyFilePreviewGallery);
  return () => {
    if (staticGroup !== EMPTY_GALLERY) return staticGroup;
    return lazyGroup ? lazyGroup() : EMPTY_GALLERY;
  };
}

export function useFilePreviewGallery() {
  const resolveGallery = useResolveFilePreviewGallery();
  return (source: FilePreviewSource): FilePreviewSource => {
    const group = resolveGallery();
    return group.length === 0
      ? source
      : {
          ...source,
          gallery: filePreviewGallery(source, group),
        };
  };
}
