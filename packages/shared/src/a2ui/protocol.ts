/** A2UI v1.0 (https://a2ui.org/specification/v1.0-a2ui/) as T3 Code renders it: the basic catalog only. */
export const A2UI_VERSION = "1.0";
export const A2UI_MIME_TYPE = "application/a2ui+json";
export const A2UI_BASIC_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const A2UI_RENDER_TOOL_NAME = "ui_render";

// Bounds that keep one surface cheap to store, sync and render on every client.
export const A2UI_MAX_MESSAGES = 64;
export const A2UI_MAX_COMPONENTS = 400;
export const A2UI_MAX_SURFACE_BYTES = 128 * 1024;
export const A2UI_MAX_SURFACES_PER_CALL = 8;
export const A2UI_MAX_TREE_DEPTH = 32;
export const A2UI_MAX_TEMPLATE_ITEMS = 200;
export const A2UI_MAX_EXPRESSION_DEPTH = 16;
const A2UI_MAX_ID_LENGTH = 128;
export const A2UI_MAX_ERRORS = 20;

export type A2uiJson = null | boolean | number | string | A2uiJson[] | { [key: string]: A2uiJson };
export type A2uiDataModel = { [key: string]: A2uiJson };

export interface A2uiComponent {
  readonly id: string;
  readonly component: string;
  readonly [property: string]: unknown;
}

export type A2uiErrorCode =
  | "VALIDATION_FAILED"
  | "UNALLOWED_PARENT"
  | "UNALLOWED_CHILD"
  | "INTEGRITY_ERROR"
  | "INVALID_FUNCTION_CALL"
  | "EXPRESSION_ERROR";

/** The spec's standard validation error, which the model reads to fix its payload. */
export interface A2uiError {
  readonly code: A2uiErrorCode;
  readonly surfaceId?: string;
  /** JSON Pointer into the submitted message list, e.g. `/0/createSurface/components/2/text`. */
  readonly path: string;
  readonly message: string;
}

export interface A2uiCreateSurface {
  readonly surfaceId: string;
  readonly catalogId?: string;
  readonly sendDataModel?: boolean;
  readonly components?: ReadonlyArray<A2uiComponent>;
  readonly dataModel?: A2uiDataModel;
  readonly metadata?: { readonly extensions?: Record<string, unknown> };
}

export type A2uiAgentMessage =
  | { readonly version: "1.0"; readonly createSurface: A2uiCreateSurface }
  | {
      readonly version: "1.0";
      readonly updateComponents: {
        readonly surfaceId: string;
        readonly components: ReadonlyArray<A2uiComponent>;
      };
    }
  | {
      readonly version: "1.0";
      readonly updateDataModel: {
        readonly surfaceId: string;
        readonly path?: string;
        readonly value: A2uiJson;
      };
    }
  | { readonly version: "1.0"; readonly deleteSurface: { readonly surfaceId: string } };

export const a2uiMessageSurfaceId = (message: A2uiAgentMessage): string =>
  "createSurface" in message
    ? message.createSurface.surfaceId
    : "updateComponents" in message
      ? message.updateComponents.surfaceId
      : "updateDataModel" in message
        ? message.updateDataModel.surfaceId
        : message.deleteSurface.surfaceId;

/** The renderer's current view of one surface. Components are keyed by id. */
export interface A2uiSurfaceState {
  readonly surfaceId: string;
  readonly catalogId: string;
  readonly sendDataModel: boolean;
  readonly components: Readonly<Record<string, A2uiComponent>>;
  readonly dataModel: A2uiDataModel;
}

/** The body of a renderer→agent `action` message. */
export interface A2uiAction {
  readonly name: string;
  readonly surfaceId: string;
  readonly sourceComponentId: string;
  readonly timestamp: string;
  readonly userMessage?: string;
  readonly context: Readonly<Record<string, A2uiJson>>;
}

export const BASIC_ICON_NAMES = [
  "accountCircle",
  "add",
  "arrowBack",
  "arrowForward",
  "attachFile",
  "calendarToday",
  "call",
  "camera",
  "check",
  "close",
  "delete",
  "download",
  "edit",
  "event",
  "error",
  "fastForward",
  "favorite",
  "favoriteOff",
  "folder",
  "help",
  "home",
  "info",
  "locationOn",
  "lock",
  "lockOpen",
  "mail",
  "menu",
  "moreVert",
  "moreHoriz",
  "notificationsOff",
  "notifications",
  "pause",
  "payment",
  "person",
  "phone",
  "photo",
  "play",
  "print",
  "refresh",
  "rewind",
  "search",
  "send",
  "settings",
  "share",
  "shoppingCart",
  "skipNext",
  "skipPrevious",
  "star",
  "starHalf",
  "starOff",
  "stop",
  "upload",
  "visibility",
  "visibilityOff",
  "volumeDown",
  "volumeMute",
  "volumeOff",
  "volumeUp",
  "warning",
] as const;
export type A2uiIconName = (typeof BASIC_ICON_NAMES)[number];

// UAX #31 identifiers, which the spec requires of component ids and catalog names.
const IDENTIFIER = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
export const isA2uiIdentifier = (value: string): boolean =>
  value.length > 0 && value.length <= A2UI_MAX_ID_LENGTH && IDENTIFIER.test(value);

export const isA2uiRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
