import { requireNativeModule } from "expo";
import { Platform } from "react-native";

const SAVABLE_IMAGE_MIME_TYPE = /^image\/(png|jpe?g|gif|webp|heic|heif)$/i;
// Photos on iOS takes only QuickTime and MPEG-4 movies; Android's MediaStore also takes WebM.
const SAVABLE_VIDEO_MIME_TYPE =
  Platform.OS === "android"
    ? /^video\/(mp4|quicktime|x-m4v|webm)$/i
    : /^video\/(mp4|quicktime|x-m4v)$/i;

function baseMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim() ?? "";
}

// Android 9 and older need a storage permission to add media, so they keep the share sheet.
export function canSaveToLibrary(mimeType: string): boolean {
  const type = baseMimeType(mimeType);
  return (
    (SAVABLE_IMAGE_MIME_TYPE.test(type) || SAVABLE_VIDEO_MIME_TYPE.test(type)) &&
    (Platform.OS === "ios" || (Platform.OS === "android" && Platform.Version >= 29))
  );
}

/** Adds a local image or video file to Photos on iOS, or to Pictures or Movies/T3 Code on Android. */
export function saveToLibrary(uri: string, mimeType: string, name: string): Promise<void> {
  return requireNativeModule<{
    saveMediaToLibrary(uri: string, mimeType: string, name: string): Promise<void>;
  }>("T3NativeControls").saveMediaToLibrary(uri, baseMimeType(mimeType), name);
}
