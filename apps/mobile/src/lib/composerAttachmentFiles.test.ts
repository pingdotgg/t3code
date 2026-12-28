import { describe, expect, it } from "vite-plus/test";

import {
  composerAttachmentFileReferenceKey,
  isImageManipulatorCacheFile,
  isImagePickerCacheFile,
  resolveOwnedComposerAttachmentFileUri,
} from "./composerAttachmentFiles";

const OLD_CONTAINER = "11111111-1111-4111-8111-111111111111";
const CURRENT_CONTAINER = "22222222-2222-4222-8222-222222222222";
const FILE_NAME = "33333333-3333-4333-8333-333333333333-report%20%252F%20%23.pdf";

describe("owned attachment paths", () => {
  it.each(["file:///var/mobile/Containers/Data/Application/"])(
    "resolves saved files after an iOS container move under %s",
    (prefix) => {
      const oldUri = `${prefix}${OLD_CONTAINER}/Documents/t3-composer-attachments/${FILE_NAME}`;
      const documentUri = `${prefix}${CURRENT_CONTAINER}/Documents/`;
      const currentUri = `${documentUri}t3-composer-attachments/${FILE_NAME}`;

      expect(resolveOwnedComposerAttachmentFileUri(oldUri, documentUri)).toBe(currentUri);
      expect(composerAttachmentFileReferenceKey(oldUri)).toBe(
        composerAttachmentFileReferenceKey(currentUri),
      );
    },
  );

  it.each([
    `file:///private/var/mobile/Containers/Shared/FileProvider/other/Documents/t3-composer-attachments/${FILE_NAME}`,
    `content://shared/t3-composer-attachments/${FILE_NAME}`,
    `file:///var/mobile/Containers/Data/Application/${OLD_CONTAINER}/Documents/t3-composer-attachments/..%2F..%2Fsender.pdf`,
  ])("does not rebase an external or escaped path: %s", (uri) => {
    expect(
      resolveOwnedComposerAttachmentFileUri(
        uri,
        `file:///var/mobile/Containers/Data/Application/${CURRENT_CONTAINER}/Documents/`,
      ),
    ).toBeNull();
  });

  it("matches only strict ImagePicker and ImageManipulator cache URIs", () => {
    const iosCache = "file:///var/mobile/Caches/";
    const androidCache = "file:///data/user/0/codes.t3.app/cache";

    expect(
      isImagePickerCacheFile(
        `file:///private/var/mobile/Caches/ImagePicker/${OLD_CONTAINER}.heic`,
        iosCache,
      ),
    ).toBe(true);
    expect(
      isImagePickerCacheFile(
        `file:///data/data/codes.t3.app/cache/ImagePicker/${OLD_CONTAINER}`,
        androidCache,
      ),
    ).toBe(true);
    expect(
      isImagePickerCacheFile(`file:///var/mobile/Caches/ImagePicker/${OLD_CONTAINER}.`, iosCache),
    ).toBe(true);

    expect(
      isImageManipulatorCacheFile(
        `file:///private/var/mobile/Caches/ImageManipulator/${OLD_CONTAINER}.jpg`,
        iosCache,
      ),
    ).toBe(true);
    expect(
      isImageManipulatorCacheFile(
        `file:///data/data/codes.t3.app/cache/ImageManipulator/${OLD_CONTAINER}.png`,
        androidCache,
      ),
    ).toBe(true);

    for (const rejected of [
      `file:///var/mobile/Caches/ImagePicker/..%2F${OLD_CONTAINER}.jpg`,
      `file:///var/mobile/Caches/ImagePicker/nested/${OLD_CONTAINER}.jpg`,
      "file:///var/mobile/Caches/ImagePicker/photo.jpg",
      `file:///var/mobile/Documents/t3-composer-attachments/${OLD_CONTAINER}-photo.jpg`,
      "content://media/external/images/media/42",
      "ph://asset-id",
    ]) {
      expect(isImagePickerCacheFile(rejected, iosCache)).toBe(false);
    }

    for (const rejected of [
      `file:///var/mobile/Caches/ImageManipulator/${OLD_CONTAINER}`,
      `file:///var/mobile/Caches/ImageManipulator/${OLD_CONTAINER}.`,
      `file:///var/mobile/Caches/ImageManipulator/..%2F${OLD_CONTAINER}.jpg`,
      `file:///var/mobile/Caches/ImagePicker/${OLD_CONTAINER}.jpg`,
      "content://media/external/images/media/42",
    ]) {
      expect(isImageManipulatorCacheFile(rejected, iosCache)).toBe(false);
    }
  });
});
