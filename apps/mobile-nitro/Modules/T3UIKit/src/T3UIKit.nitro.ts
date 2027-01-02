import { Android, iOS, type HybridObject } from "nitro-core";
import type { View, ViewController } from "nitro-ui-renderer/hybrids";

export * from "#nitro/T3UIKit";

/** A row in {@linkcode T3UIKit.chooseOption}. */
export interface ChoiceOption {
  readonly title: string;
  readonly selected: boolean;
}

/** A button in {@linkcode T3UIKit.alert}: `default`, `cancel` or `destructive`. */
export interface AlertButton {
  readonly title: string;
  readonly style: string;
}

/** Limits the attachment pickers apply while they copy picks into the app's cache. */
export interface AttachmentPickerOptions {
  /** At most this many picks; the photo picker stops selection there. */
  readonly selectionLimit: number;
  /** Allows library videos and hold-to-record in the camera. */
  readonly includeVideos: boolean;
  /** Images over this, or of another format, are rendered again as JPEG until they fit. */
  readonly maxImageBytes: number;
  /** Longer PNG and JPEG edges are scaled down to this. */
  readonly maxImageEdge: number;
  /** MIME types an image may keep its own bytes in. */
  readonly imageMimeTypes: string[];
  /**
   * Caps a recorded video. Android also stops copying a picked file one byte past it, so a
   * `sizeBytes` above it means the file is too large and its copy is cut short.
   */
  readonly maxVideoBytes: number;
  readonly shutterLabel: string;
  readonly recordingLabel: string;
  readonly startVideoLabel: string;
  readonly stopVideoLabel: string;
}

/** A picked file, copied under the cache directory's `composer-attachments/`. */
export interface PickedAttachment {
  /** Relative to the app's cache directory, as T3Platform's cache file APIs take it. */
  readonly path: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** `image` (fitted to the options), `video` or `file`. */
  readonly kind: string;
  /** Pixel size of an image or video; 0 otherwise. */
  readonly width: number;
  readonly height: number;
  /** A small JPEG of an image or video's first frame, relative to the cache; empty if none. */
  readonly thumbnailPath: string;
}

/** One field of {@linkcode T3UIKit.promptSecrets}. */
export interface SecretPromptField {
  /** Read by VoiceOver. */
  readonly label: string;
  readonly placeholder: string;
  /** Masked, with a button to show it. */
  readonly secure: boolean;
}

/** An SF Symbol as SymbolIconView draws it: its name, point size and CSS color. */
export interface SymbolPreload {
  name: string;
  size: number;
  color: string;
}

/** What a picker returns: the copied picks and the names of those it could not read. */
export interface AttachmentPickResult {
  readonly attachments: PickedAttachment[];
  readonly failedNames: string[];
}

/** One recent photo or video entry from PhotoKit for the native attachment grid. */
export interface RecentPhotoAsset {
  readonly id: string;
  /** Milliseconds since 1970; 0 when unknown. */
  readonly createdAt: number;
  readonly isScreenshot: boolean;
  /** `"photo"` or `"video"`. */
  readonly mediaType: string;
  /** Video duration in seconds; 0 for photos. */
  readonly duration: number;
}

/** Live camera session state emitted by the unified attachment sheet. */
export interface AttachmentCameraState {
  readonly status: string;
  readonly position: string;
  readonly canFlip: boolean;
  readonly reason: string;
}

/** One page of {@linkcode T3UIKit.presentImageViewer}. */
export interface ImageViewerItem {
  /** Empty while JS still mints it; {@linkcode T3UIKit.updateImageViewer} delivers it later. */
  readonly url: string;
  readonly title: string;
  /** The thumbnail the viewer opens from and closes into; its pixels show until the original loads. */
  readonly source?: View;
}

/** The viewer's copy, translated in JS. `counter` holds `{position}` and `{total}`. */
export interface ImageViewerLabels {
  readonly loadFailed: string;
  readonly tryAgain: string;
  readonly save: string;
  readonly saved: string;
  readonly saveFailed: string;
  readonly saveFailedDetail: string;
  readonly photosDenied: string;
  readonly ok: string;
  readonly counter: string;
}

/** UIKit behavior Nitro UI does not expose directly: sheets, keyboard dismissal, scroll edge effects. */
@iOS({ language: "swift", implementation: { className: "HybridT3UIKit" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3UIKit" } })
export declare class T3UIKit extends HybridObject {
  public constructor();

  /** Ends editing in the key window, which hides the keyboard. */
  dismiss(): void;

  /**
   * Presents the rendered React root as a page sheet. An empty title hides the title and
   * close button. iOS can still use the bar for search. An empty placeholder hides search.
   * With a title, `onConfirm` adds a checkmark that calls it and closes the sheet. Close
   * then cancels. A sheet over another stacks on iOS and replaces it on Android.
   * `fitsContent` makes it as tall as the page it scrolls on Android; iOS keeps its page sheet.
   */
  presentSheet(
    content: ViewController,
    title: string,
    searchPlaceholder: string,
    fitsContent: boolean,
    onSearchTextChanged: (text: string) => void,
    onDismiss: () => void,
    onConfirm?: () => void,
  ): void;

  /** Dismisses the topmost sheet. */
  dismissSheet(): void;

  /**
   * Replaces the app's UITabBar with apps/mobile's phone tab bar: a glass capsule of icon tabs
   * (each labelled with its tab title for VoiceOver) and a glass compose circle beside it that
   * calls `onPress`. `selectedSystemImages` holds each tab's selected-state symbol, or "" for none.
   */
  installComposeTab(
    title: string,
    systemImage: string,
    selectedSystemImages: string[],
    onPress: () => void,
  ): void;

  /** The app's language for the native alerts' own Cancel and OK buttons. */
  setAlertButtonTitles(cancel: string, ok: string): void;

  /** Hides the floating tab bar while a tab has a screen pushed, like apps/mobile on a phone. */
  setComposeTabHidden(hidden: boolean): void;

  /**
   * Android's compose FAB above the docked tab bar belongs to the Chats tab, so it shows only while
   * that tab is selected. iOS keeps its compose button beside the tab bar and ignores this.
   */
  setComposeFabShown(shown: boolean): void;

  /** A native action sheet over the top view controller; resolves the chosen index, or -1. */
  chooseOption(title: string, options: ChoiceOption[]): Promise<number>;

  /** A native alert over the top view controller; resolves the tapped button's index. */
  alert(title: string, message: string, buttons: AlertButton[]): Promise<number>;

  /** The camera permission: `granted`, `denied`, `restricted` or `undetermined`. */
  cameraPermission(): string;

  /** Asks for the camera when undetermined; resolves whether it is granted. */
  requestCameraPermission(): Promise<boolean>;

  /**
   * A native alert with Cancel and one action (red when `destructive`); resolves whether the
   * action was chosen. An empty `actionTitle` shows a plain alert with only OK.
   */
  confirm(
    title: string,
    message: string,
    actionTitle: string,
    destructive: boolean,
  ): Promise<boolean>;

  /** The system share sheet for a link. */
  shareURL(url: string): void;

  /**
   * The system share sheet for base64 `data` as a file named `fileName`; resolves whether it was
   * shared. Base64, since an ArrayBuffer parameter here clashes with the renderer's Swift header.
   */
  shareFile(base64: string, fileName: string): Promise<boolean>;

  /**
   * Saves an image or video URL (remote HTTP(S) or local file) to Photos on iOS, or to
   * Pictures/T3 Code or Movies/T3 Code on Android 10+. Shows `toastMessage` on Android when non-empty.
   */
  saveToMediaLibrary(
    url: string,
    mimeType: string,
    name: string,
    toastMessage: string,
  ): Promise<void>;

  /**
   * An alert with a text field; resolves the text, or undefined when cancelled. An empty `message`
   * or `placeholder` shows none.
   */
  prompt(
    title: string,
    message: string,
    placeholder: string,
    initialValue: string,
    confirmTitle: string,
  ): Promise<string | undefined>;

  /**
   * An alert of secret fields that stay out of autofill, suggestions and password saving; its
   * action is enabled once every field has a value. Resolves the values in field order, or
   * undefined when cancelled. The fields are emptied before the alert closes.
   */
  promptSecrets(
    title: string,
    message: string,
    fields: SecretPromptField[],
    confirmTitle: string,
  ): Promise<string[] | undefined>;

  /**
   * A sheet with an inline date and time picker starting at `initialIso`, no earlier than
   * `minimumIso`; resolves the chosen time as ISO 8601, or undefined when cancelled.
   */
  pickDate(
    title: string,
    confirmTitle: string,
    initialIso: string,
    minimumIso: string,
  ): Promise<string | undefined>;

  /**
   * The system color picker (iOS only), without opacity, starting at `color` or at none when that is
   * empty. Reports each color as `#rrggbb` while the user tries them, then once that it closed.
   */
  pickColor(
    title: string,
    color: string,
    onChange: (color: string) => void,
    onClose: () => void,
  ): void;

  /**
   * apps/mobile's toast: `message`, an optional `actionTitle` button, swipe to dismiss. Showing
   * another replaces it without its `onDismiss`. `inSidebar` keeps it in a visible sidebar column.
   */
  showToast(
    message: string,
    actionTitle: string,
    inSidebar: boolean,
    onAction: () => void,
    onDismiss: () => void,
  ): void;

  /** Removes the toast, if any, without calling its callbacks. */
  hideToast(): void;

  /**
   * The system photo picker (PHPickerViewController), multi-select up to the limit; picks are
   * copied into the cache so they outlive the picker. Resolves empty when cancelled.
   */
  pickMedia(options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /**
   * Takes a photo or records a video with audio. Resolves empty when cancelled;
   * rejects when there is no camera or access is denied.
   */
  takePhoto(options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /**
   * The document picker (UIDocumentPickerViewController) for any file, multi-select. Pictures in
   * an image MIME type under `maxImageBytes` come back as fitted images; the rest as files.
   */
  pickDocuments(options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /**
   * Copies `file://` URLs (pasted or dropped images) into the cache like the photo picker's picks,
   * fitting images to the options; the originals are left alone. A document the iOS composer
   * staged for a paste is moved instead, and keeps its staged `<uuid>-<name>` as its name.
   */
  importAttachmentFiles(
    fileURLs: string[],
    options: AttachmentPickerOptions,
  ): Promise<AttachmentPickResult>;

  /**
   * Quick Look over cache files (relative to the app's cache directory), opened at `index` and
   * swiping between them: images, videos, PDFs, text and other documents it can draw.
   */
  previewCacheFiles(paths: string[], names: string[], index: number): void;

  /**
   * apps/mobile's full-screen image gallery (iOS only): it grows out of the tapped thumbnail,
   * pages, pinch- and double-tap-zooms, hides its bars on tap, closes on a vertical swipe and
   * saves or shares the original. `onDismiss` fires once it is gone.
   */
  presentImageViewer(
    items: ImageViewerItem[],
    selectedIndex: number,
    labels: ImageViewerLabels,
    onDismiss: () => void,
  ): void;

  /** Delivers the open viewer a URL that was still resolving; an empty one marks the page failed. */
  updateImageViewer(index: number, url: string): void;

  /** A light impact haptic, like apps/mobile's on list actions. */
  impactHaptic(): void;

  /** Whether frame hitch recording is on; it persists across launches. */
  isHitchRecording(): boolean;
  /** Turns frame hitch recording on or off. On keeps the display at its top rate. */
  setHitchRecording(enabled: boolean): void;
  /** A plain-text report of recorded frame hitches and the list binds inside them. */
  hitchReport(): string;
  /** Forgets recorded hitches and restarts the clock. */
  clearHitches(): void;

  /**
   * Draws SF Symbols off the main thread into SymbolIconView's cache, so the first row to show
   * one does not draw it during its bind. Does nothing on Android, which has no SF Symbols.
   */
  preloadSymbols(symbols: SymbolPreload[]): void;

  /**
   * Renders SVG source to PNG bytes, `pixelSize` on its longer edge, with CoreSVG, since UIImage
   * cannot decode SVG. Rejects when CoreSVG cannot read it.
   */
  rasterizeSvg(svg: string, pixelSize: number): Promise<ArrayBuffer>;

  /**
   * A video's first frame as JPEG bytes, at most `maxEdge` pixels on its longer edge, for an inline
   * player's poster. Takes a signed HTTP(S) or `file://` URL; rejects when no frame can be read.
   */
  videoPoster(url: string, maxEdge: number): Promise<ArrayBuffer>;

  /**
   * Selects UTF-16 offsets `start`..`end` in the focused text input (a caret when equal).
   * Nitro UI's TextInput keeps its selection across `setText`, so an insertion moves it here.
   */
  setFocusedTextSelection(start: number, end: number): void;

  /** Whether the system asks for less motion: Reduce Motion on iOS, no animations on Android. */
  reducesMotion(): boolean;

  /** Whether any native List is currently being dragged or decelerating. */
  isListScrolling(): boolean;

  /** Resolves once no native List is dragging or decelerating and the main run loop is idle. */
  waitForScrollIdle(): Promise<void>;

  /**
   * Configures global hardware keyboard shortcuts (`commandPalette`, `newTask`, `focusSearch`,
   * `back`, `files`, `terminal`, `review`, `copyThreadReference`, `toggleSidebar`, `toggleInspector`, `cycleHost`, `arrangeThreads`,
   * `paletteNext`, `palettePrevious`, `paletteDismiss`, `thread.jump.1`..`thread.jump.9`).
   */
  setHardwareKeyboardCommands(
    enabledCommands: string[],
    onCommand: ((command: string) => void) | undefined,
  ): void;

  /**
   * Shows or updates the floating edge-docked dictation pill above navigation bars and sheets
   * while recording/transcribing continues away from its composer.
   */
  showVoicePill(
    phase: string,
    label: string,
    statusLabel: string,
    elapsedText: string,
    retryable: boolean,
    onCancel: () => void,
    onStop: () => void,
    onRetry: () => void,
  ): void;

  /** Removes the floating dictation pill, if shown. */
  hideVoicePill(): void;

  /**
   * Syncs the native chrome palette from a JSON config. Android also takes the navigation colors
   * and connection state; iOS takes only the TextInput colors.
   */
  setAndroidNavigationStyle(style: string): void;

  /**
   * How far, in points/dp, above the window's bottom edge the app's tab bar ends where it sits
   * beside content rather than below it: the iPhone Duo's rail, or an Android split's sidebar.
   * Bottom chrome beside it lines up with it. Undefined while no bar sits beside content.
   */
  bottomBarLine(): number | undefined;

  /**
   * iOS hardware/chrome posture: `"phone"`, `"pad"`, `"duo-folded"`, `"duo-unfolded-portrait"`,
   * or `"duo-unfolded-landscape"`. Android always reports `"phone"`.
   */
  chromePosture(): string;

  /** Subscribes to iOS chrome posture changes (folding/unfolding or rotating an iPhone Duo). */
  setOnChromePostureChanged(listener: ((posture: string) => void) | undefined): void;

  /** Current PhotoKit read permission: `all`, `limited`, `denied`, `restricted`, `undetermined`, or `unavailable`. */
  attachmentPhotoAccess(): string;

  /** Requests PhotoKit readWrite permission on iOS; resolves the updated status string. */
  requestPhotoLibraryAccess(): Promise<string>;

  /** Presents iOS's limited-library selection sheet. */
  presentLimitedLibraryPicker(): void;

  /** Fetches the newest `limit` photos (and videos when `includeVideos` is true) from PhotoKit. */
  recentPhotos(limit: number, includeVideos: boolean): Promise<RecentPhotoAsset[]>;

  /** Subscribes to PhotoKit library changes while the attachment grid is open. */
  setOnPhotoLibraryChange(listener: (() => void) | undefined): void;

  /** Exports chosen PhotoKit asset ids into the app cache, fitted with `options`. */
  exportPhotoAssets(ids: string[], options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /** Starts the shared video-only live camera for the attachment sheet. */
  startAttachmentCamera(position: string, onState: (state: AttachmentCameraState) => void): void;

  /** Stops the shared live camera for the attachment sheet. */
  stopAttachmentCamera(): void;

  /** Captures a still photo from the running attachment camera and copies it into the cache. */
  captureAttachmentPhoto(options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /** Whether native document scanning (VisionKit on iOS, ML Kit on Android) is supported. */
  isDocumentScannerSupported(): boolean;

  /** Scans one or more pages into a PDF copied into the app cache. */
  scanDocument(options: AttachmentPickerOptions): Promise<AttachmentPickResult>;

  /** Animates the active presented sheet to its full height detent. */
  expandActiveSheet(): void;
}
