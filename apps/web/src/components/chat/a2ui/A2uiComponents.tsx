import {
  a2uiDisplayString,
  coerceA2uiBoolean,
  parseA2uiNumber,
  resolveA2uiPath,
  type A2uiScope,
} from "@t3tools/shared/a2ui/expressions";
import {
  A2UI_MAX_TREE_DEPTH,
  isA2uiRecord,
  type A2uiComponent,
  type A2uiDataModel,
  type A2uiJson,
} from "@t3tools/shared/a2ui/protocol";
import { resolveA2uiChildren } from "@t3tools/shared/a2ui/tree";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BellIcon,
  BellOffIcon,
  CalendarDaysIcon,
  CalendarIcon,
  CameraIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  CircleUserRoundIcon,
  CreditCardIcon,
  DownloadIcon,
  EllipsisIcon,
  EllipsisVerticalIcon,
  EyeIcon,
  EyeOffIcon,
  FastForwardIcon,
  FolderIcon,
  HeartIcon,
  HeartOffIcon,
  HouseIcon,
  ImageIcon,
  InfoIcon,
  LockIcon,
  LockOpenIcon,
  type LucideIcon,
  MailIcon,
  MapPinIcon,
  MenuIcon,
  PaperclipIcon,
  PauseIcon,
  PencilIcon,
  PhoneIcon,
  PlayIcon,
  PlusIcon,
  PrinterIcon,
  RefreshCwIcon,
  RewindIcon,
  SearchIcon,
  SendIcon,
  SettingsIcon,
  Share2Icon,
  ShoppingCartIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SmartphoneIcon,
  SquareIcon,
  StarHalfIcon,
  StarIcon,
  StarOffIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  UserIcon,
  Volume1Icon,
  Volume2Icon,
  VolumeOffIcon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { createContext, type ReactNode, use, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Separator } from "~/components/ui/separator";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";

import {
  a2uiBoundPath,
  a2uiChecks,
  a2uiDateInputType,
  resolveA2uiValue,
  safeA2uiImageUrl,
  safeA2uiMediaUrl,
  safeA2uiSvgPath,
} from "./a2uiSurface.logic";

export interface A2uiRenderState {
  readonly components: Readonly<Record<string, A2uiComponent>>;
  readonly dataModel: A2uiDataModel;
  /** The server's copy, without local edits: media loads only from what the agent sent. */
  readonly serverDataModel: A2uiDataModel;
  readonly readOnly: boolean;
  readonly locale: string | undefined;
  /** Unique per surface, for ids that tie labels and messages to their inputs. */
  readonly idPrefix: string;
  readonly setValue: (pointer: string, value: A2uiJson) => void;
  readonly onAction: (component: A2uiComponent, scope: A2uiScope) => void;
}

export const A2uiRenderCtx = createContext<A2uiRenderState>(null!);
// Inside a Modal's trigger a click opens the modal instead of running the button's action.
const ModalTriggerCtx = createContext<(() => void) | null>(null);
const InButtonCtx = createContext(false);

const ICONS: Readonly<Record<string, LucideIcon>> = {
  accountCircle: CircleUserRoundIcon,
  add: PlusIcon,
  arrowBack: ArrowLeftIcon,
  arrowForward: ArrowRightIcon,
  attachFile: PaperclipIcon,
  calendarToday: CalendarIcon,
  call: PhoneIcon,
  camera: CameraIcon,
  check: CheckIcon,
  close: XIcon,
  delete: Trash2Icon,
  download: DownloadIcon,
  edit: PencilIcon,
  event: CalendarDaysIcon,
  error: CircleAlertIcon,
  fastForward: FastForwardIcon,
  favorite: HeartIcon,
  favoriteOff: HeartOffIcon,
  folder: FolderIcon,
  help: CircleHelpIcon,
  home: HouseIcon,
  info: InfoIcon,
  locationOn: MapPinIcon,
  lock: LockIcon,
  lockOpen: LockOpenIcon,
  mail: MailIcon,
  menu: MenuIcon,
  moreVert: EllipsisVerticalIcon,
  moreHoriz: EllipsisIcon,
  notificationsOff: BellOffIcon,
  notifications: BellIcon,
  pause: PauseIcon,
  payment: CreditCardIcon,
  person: UserIcon,
  phone: SmartphoneIcon,
  photo: ImageIcon,
  play: PlayIcon,
  print: PrinterIcon,
  refresh: RefreshCwIcon,
  rewind: RewindIcon,
  search: SearchIcon,
  send: SendIcon,
  settings: SettingsIcon,
  share: Share2Icon,
  shoppingCart: ShoppingCartIcon,
  skipNext: SkipForwardIcon,
  skipPrevious: SkipBackIcon,
  star: StarIcon,
  starHalf: StarHalfIcon,
  starOff: StarOffIcon,
  stop: SquareIcon,
  upload: UploadIcon,
  visibility: EyeIcon,
  visibilityOff: EyeOffIcon,
  volumeDown: Volume1Icon,
  volumeMute: VolumeXIcon,
  volumeOff: VolumeOffIcon,
  volumeUp: Volume2Icon,
  warning: TriangleAlertIcon,
};

const JUSTIFY: Readonly<Record<string, string>> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
  stretch: "justify-stretch",
};
const ALIGN: Readonly<Record<string, string>> = {
  start: "items-start",
  center: "items-center",
  end: "items-end",
  stretch: "items-stretch",
};
const IMAGE_FIT: Readonly<Record<string, string>> = {
  contain: "object-contain",
  cover: "object-cover",
  fill: "object-fill",
  none: "object-none",
  scaleDown: "object-scale-down",
};
const IMAGE_VARIANT: Readonly<Record<string, string>> = {
  icon: "size-6",
  avatar: "size-10 rounded-full",
  smallFeature: "max-h-24 max-w-40 rounded-md",
  mediumFeature: "max-h-48 max-w-full rounded-md",
  largeFeature: "max-h-80 max-w-full rounded-md",
  header: "max-h-64 w-full rounded-md",
};

interface NodeProps {
  readonly componentId: string;
  readonly scope: A2uiScope;
  readonly depth: number;
  readonly ancestors: ReadonlyArray<string>;
}

function useResolve(scope: A2uiScope) {
  const { locale } = use(A2uiRenderCtx);
  return (value: unknown) => resolveA2uiValue(value, scope, locale);
}

/** A URL bound to an input would otherwise fetch an agent-chosen address on every keystroke. */
function useResolveMedia(scope: A2uiScope) {
  const { locale, serverDataModel } = use(A2uiRenderCtx);
  return (value: unknown) =>
    resolveA2uiValue(value, { ...scope, dataModel: serverDataModel }, locale);
}

/** An id-safe form of the scope's path; `_` only starts an escape, so distinct paths stay distinct. */
function scopeKey(scope: A2uiScope) {
  return scope.basePath.replace(/[^A-Za-z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);
}

/**
 * Templates expand over the agent's data, never the user's unsent edits: otherwise an edit could
 * mount a component, such as an Image, whose request reveals the answer before it is submitted.
 */
function expandChildren(childList: unknown, scope: A2uiScope, serverDataModel: A2uiDataModel) {
  return resolveA2uiChildren(childList, { ...scope, dataModel: serverDataModel }).map((child) => ({
    ...child,
    scope: { ...child.scope, dataModel: scope.dataModel },
  }));
}

/** ARIA from `@accessibility`; explicit attributes win over what the component implies. */
function useAccessibility(component: A2uiComponent, scope: A2uiScope) {
  const resolve = useResolve(scope);
  const { idPrefix } = use(A2uiRenderCtx);
  const accessibility = isA2uiRecord(component["@accessibility"])
    ? component["@accessibility"]
    : undefined;
  const label =
    accessibility?.label === undefined
      ? undefined
      : a2uiDisplayString(resolve(accessibility.label));
  const description =
    accessibility?.description === undefined
      ? undefined
      : a2uiDisplayString(resolve(accessibility.description));
  const live = accessibility?.live;
  const descriptionId = description
    ? `${idPrefix}-${component.id}-${scopeKey(scope)}-description`
    : undefined;
  return {
    props: {
      ...(label ? { "aria-label": label } : {}),
      ...(descriptionId ? { "aria-describedby": descriptionId } : {}),
      ...(live === "polite" || live === "assertive"
        ? { "aria-live": live as "polite" | "assertive" }
        : {}),
      ...(accessibility?.hidden !== undefined && coerceA2uiBoolean(resolve(accessibility.hidden))
        ? { "aria-hidden": true }
        : {}),
    },
    description:
      descriptionId === undefined ? null : (
        <span id={descriptionId} className="sr-only">
          {description}
        </span>
      ),
  };
}

function weightStyle(component: A2uiComponent) {
  return typeof component.weight === "number" && component.weight > 0
    ? { flexGrow: component.weight, flexBasis: 0, minWidth: 0 }
    : undefined;
}

export function A2uiNode({ componentId, scope, depth, ancestors }: NodeProps) {
  const { components } = use(A2uiRenderCtx);
  const component = components[componentId];
  // A component that has not arrived yet, or a cycle back to an ancestor, renders nothing.
  if (component === undefined || depth > A2UI_MAX_TREE_DEPTH || ancestors.includes(componentId)) {
    return null;
  }
  return (
    <A2uiComponentView
      component={component}
      scope={scope}
      depth={depth}
      ancestors={[...ancestors, componentId]}
    />
  );
}

function Children({
  childList,
  scope,
  depth,
  ancestors,
}: {
  readonly childList: unknown;
  readonly scope: A2uiScope;
  readonly depth: number;
  readonly ancestors: ReadonlyArray<string>;
}) {
  const { serverDataModel } = use(A2uiRenderCtx);
  return expandChildren(childList, scope, serverDataModel).map((child) => (
    <A2uiNode
      key={child.key}
      componentId={child.componentId}
      scope={child.scope}
      depth={depth + 1}
      ancestors={ancestors}
    />
  ));
}

function A2uiComponentView({
  component,
  scope,
  depth,
  ancestors,
}: {
  readonly component: A2uiComponent;
  readonly scope: A2uiScope;
  readonly depth: number;
  readonly ancestors: ReadonlyArray<string>;
}) {
  const { serverDataModel } = use(A2uiRenderCtx);
  const { props: aria, description } = useAccessibility(component, scope);
  const child = (id: unknown): ReactNode =>
    typeof id === "string" ? (
      <A2uiNode componentId={id} scope={scope} depth={depth + 1} ancestors={ancestors} />
    ) : null;
  const style = weightStyle(component);
  let content: ReactNode;
  switch (component.component) {
    case "Text":
      content = <A2uiText component={component} scope={scope} />;
      break;
    case "Image":
      content = <A2uiImage component={component} scope={scope} />;
      break;
    case "Icon":
      content = <A2uiIcon component={component} scope={scope} />;
      break;
    case "Video":
      content = <A2uiVideo component={component} scope={scope} />;
      break;
    case "AudioPlayer":
      content = <A2uiAudio component={component} scope={scope} />;
      break;
    case "Row":
    case "Column":
      content = (
        <div
          className={cn(
            "flex min-w-0 gap-2",
            component.component === "Row" ? "flex-row flex-wrap" : "flex-col",
            JUSTIFY[String(component.justify ?? "start")],
            ALIGN[String(component.align ?? "stretch")],
          )}
        >
          <Children
            childList={component.children}
            scope={scope}
            depth={depth}
            ancestors={ancestors}
          />
        </div>
      );
      break;
    case "List":
      content = (
        <div
          role="list"
          className={cn(
            "flex min-w-0 gap-2",
            component.direction === "horizontal"
              ? "flex-row overflow-x-auto pb-1"
              : "max-h-96 flex-col overflow-y-auto",
            ALIGN[String(component.align ?? "stretch")],
          )}
        >
          {expandChildren(component.children, scope, serverDataModel).map((item) => (
            <div role="listitem" key={item.key} className="min-w-0 shrink-0">
              <A2uiNode
                componentId={item.componentId}
                scope={item.scope}
                depth={depth + 1}
                ancestors={ancestors}
              />
            </div>
          ))}
        </div>
      );
      break;
    case "Card":
      content = (
        <div className="min-w-0 rounded-lg border bg-card p-3 text-card-foreground">
          {child(component.child)}
        </div>
      );
      break;
    case "Tabs":
      content = (
        <A2uiTabs component={component} scope={scope} depth={depth} ancestors={ancestors} />
      );
      break;
    case "Modal":
      content = (
        <A2uiModal component={component} scope={scope} depth={depth} ancestors={ancestors} />
      );
      break;
    case "Divider":
      content = (
        <Separator
          orientation={component.axis === "vertical" ? "vertical" : "horizontal"}
          className={component.axis === "vertical" ? "self-stretch" : "my-1"}
        />
      );
      break;
    case "Button":
      content = (
        <A2uiButton
          component={component}
          scope={scope}
          depth={depth}
          ancestors={ancestors}
          aria={aria}
        />
      );
      break;
    case "TextField":
      content = <A2uiTextField component={component} scope={scope} />;
      break;
    case "CheckBox":
      content = <A2uiCheckBox component={component} scope={scope} />;
      break;
    case "ChoicePicker":
      content = <A2uiChoicePicker component={component} scope={scope} />;
      break;
    case "Slider":
      content = <A2uiSlider component={component} scope={scope} />;
      break;
    case "DateTimeInput":
      content = <A2uiDateTimeInput component={component} scope={scope} />;
      break;
    default:
      return null;
  }
  return (
    <div
      className="min-w-0"
      style={style}
      data-a2ui-component={component.component}
      // The control itself carries a button's name; its child is often an aria-hidden icon.
      {...(component.component === "Button" ? {} : aria)}
    >
      {content}
      {description}
    </div>
  );
}

interface LeafProps {
  readonly component: A2uiComponent;
  readonly scope: A2uiScope;
}

interface ContainerProps extends LeafProps {
  readonly depth: number;
  readonly ancestors: ReadonlyArray<string>;
}

function A2uiText({ component, scope }: LeafProps) {
  const resolve = useResolve(scope);
  const resolveMedia = useResolveMedia(scope);
  const inButton = use(InButtonCtx);
  const live = a2uiDisplayString(resolve(component.text));
  // Markdown loads images and link favicons, which would send what the user types to the agent's
  // chosen host before they submit. Text that shows unsent input is therefore drawn as plain text.
  const sent = a2uiDisplayString(resolveMedia(component.text));
  if (inButton) return <span>{live}</span>;
  if (live !== sent) {
    return (
      <p
        className={cn(
          "min-w-0 whitespace-pre-wrap",
          component.variant === "caption" && "text-muted-foreground text-xs",
        )}
      >
        {live}
      </p>
    );
  }
  return (
    <ChatMarkdown
      text={sent}
      cwd={undefined}
      className={cn("min-w-0", component.variant === "caption" && "text-muted-foreground text-xs")}
    />
  );
}

function A2uiImage({ component, scope }: LeafProps) {
  const resolve = useResolve(scope);
  const resolveMedia = useResolveMedia(scope);
  const url = safeA2uiImageUrl(resolveMedia(component.url));
  if (url === undefined) return null;
  const description = a2uiDisplayString(resolve(component.description));
  return (
    <img
      src={url}
      alt={description}
      loading="lazy"
      referrerPolicy="no-referrer"
      className={cn(
        IMAGE_FIT[String(component.fit ?? "fill")],
        IMAGE_VARIANT[String(component.variant ?? "mediumFeature")],
      )}
    />
  );
}

function A2uiIcon({ component, scope }: LeafProps) {
  const resolve = useResolve(scope);
  const name = resolve(component.name);
  if (isA2uiRecord(name) || (isA2uiRecord(component.name) && "svgPath" in component.name)) {
    // A literal {svgPath} may bind the path; a bound name resolves to the {svgPath} object itself.
    const source =
      isA2uiRecord(component.name) && "svgPath" in component.name ? component.name : name;
    const path = safeA2uiSvgPath(resolve(isA2uiRecord(source) ? source.svgPath : undefined));
    if (path === undefined) return null;
    return (
      <svg viewBox="0 0 24 24" className="size-5 fill-current" aria-hidden="true">
        <path d={path} />
      </svg>
    );
  }
  const Icon = typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name] : undefined;
  return Icon === undefined ? null : <Icon className="size-5" aria-hidden="true" />;
}

function A2uiVideo({ component, scope }: LeafProps) {
  const resolveMedia = useResolveMedia(scope);
  const url = safeA2uiMediaUrl(resolveMedia(component.url));
  if (url === undefined) return null;
  const poster = safeA2uiImageUrl(resolveMedia(component.posterUrl));
  return (
    <video
      controls
      preload="metadata"
      src={url}
      poster={poster}
      className="max-h-80 w-full rounded-md bg-black"
    />
  );
}

function A2uiAudio({ component, scope }: LeafProps) {
  const resolve = useResolve(scope);
  const resolveMedia = useResolveMedia(scope);
  const url = safeA2uiMediaUrl(resolveMedia(component.url));
  if (url === undefined) return null;
  const description = a2uiDisplayString(resolve(component.description));
  return (
    <div className="flex flex-col gap-1">
      {description ? <span className="text-muted-foreground text-xs">{description}</span> : null}
      <audio controls preload="metadata" src={url} className="w-full" aria-label={description} />
    </div>
  );
}

function A2uiTabs({ component, scope, depth, ancestors }: ContainerProps) {
  const resolve = useResolve(scope);
  const { idPrefix } = use(A2uiRenderCtx);
  const [selected, setSelected] = useState(0);
  const tabs = Array.isArray(component.tabs) ? component.tabs.filter(isA2uiRecord) : [];
  const index = Math.min(selected, Math.max(0, tabs.length - 1));
  const base = `${idPrefix}-${component.id}-${scopeKey(scope)}`;
  const active = tabs[index];
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div role="tablist" className="flex gap-1 overflow-x-auto border-b">
        {tabs.map((tab, tabIndex) => (
          <button
            // oxlint-disable-next-line react/no-array-index-key -- Tabs have no ids; position is the identity.
            key={tabIndex}
            type="button"
            role="tab"
            id={`${base}-tab-${tabIndex}`}
            aria-selected={tabIndex === index}
            aria-controls={`${base}-panel`}
            tabIndex={tabIndex === index ? 0 : -1}
            onClick={() => setSelected(tabIndex)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              event.preventDefault();
              const step = event.key === "ArrowRight" ? 1 : -1;
              const next = (index + step + tabs.length) % tabs.length;
              setSelected(next);
              document.getElementById(`${base}-tab-${next}`)?.focus();
            }}
            className={cn(
              "-mb-px border-b-2 px-2.5 py-1.5 text-sm",
              tabIndex === index
                ? "border-primary font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {a2uiDisplayString(resolve(tab.title))}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-tab-${index}`}>
        {active === undefined ? null : (
          <A2uiNode
            componentId={String(active.child)}
            scope={scope}
            depth={depth + 1}
            ancestors={ancestors}
          />
        )}
      </div>
    </div>
  );
}

function A2uiModal({ component, scope, depth, ancestors }: ContainerProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <ModalTriggerCtx value={() => setOpen(true)}>
        <A2uiNode
          componentId={String(component.trigger)}
          scope={scope}
          depth={depth + 1}
          ancestors={ancestors}
        />
      </ModalTriggerCtx>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogTitle className="sr-only">{gt`Details`}</DialogTitle>
          <div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto p-5">
            <A2uiNode
              componentId={String(component.content)}
              scope={scope}
              depth={depth + 1}
              ancestors={ancestors}
            />
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function A2uiButton({
  component,
  scope,
  depth,
  ancestors,
  aria,
}: ContainerProps & { readonly aria: ReturnType<typeof useAccessibility>["props"] }) {
  const state = use(A2uiRenderCtx);
  const openModal = use(ModalTriggerCtx);
  const failures = a2uiChecks(component, scope, state.locale);
  const messageId = `${state.idPrefix}-${component.id}-${scopeKey(scope)}-checks`;
  const blocked = failures.length > 0;
  const variant =
    component.variant === "primary"
      ? "default"
      : component.variant === "borderless"
        ? "ghost"
        : "outline";
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        variant={variant}
        size="sm"
        disabled={openModal === null && (state.readOnly || blocked)}
        {...aria}
        aria-describedby={
          [aria["aria-describedby"], blocked ? messageId : undefined].filter(Boolean).join(" ") ||
          undefined
        }
        onClick={() => (openModal === null ? state.onAction(component, scope) : openModal())}
      >
        <InButtonCtx value={true}>
          <A2uiNode
            componentId={String(component.child)}
            scope={scope}
            depth={depth + 1}
            ancestors={ancestors}
          />
        </InButtonCtx>
      </Button>
      {blocked && !state.readOnly && openModal === null ? (
        <span id={messageId} className="text-muted-foreground text-xs">
          {failures[0]!.message}
        </span>
      ) : null}
    </div>
  );
}

/** Shows an input's failing checks once the user has typed, or once it already holds a value. */
function useFieldState(component: A2uiComponent, scope: A2uiScope) {
  const state = use(A2uiRenderCtx);
  const resolve = useResolve(scope);
  const [touched, setTouched] = useState(false);
  const path = a2uiBoundPath(component.value);
  const value = resolve(component.value);
  const id = `${state.idPrefix}-${component.id}-${scopeKey(scope)}`;
  const failures = a2uiChecks(component, scope, state.locale);
  const filled = value !== undefined && value !== null && value !== "";
  const shown = (touched || filled) && !state.readOnly ? failures : [];
  return {
    id,
    value,
    label: a2uiDisplayString(resolve(component.label)),
    editable: !state.readOnly && path !== undefined,
    write: (next: A2uiJson) => {
      if (path === undefined) return;
      setTouched(true);
      state.setValue(resolveA2uiPath(path, scope), next);
    },
    invalid: shown.length > 0,
    errorId: `${id}-error`,
    error:
      shown.length === 0 ? null : (
        <span id={`${id}-error`} role="alert" className="text-destructive-foreground text-xs">
          {shown[0]!.message}
        </span>
      ),
  };
}

function A2uiTextField({ component, scope }: LeafProps) {
  const field = useFieldState(component, scope);
  const resolve = useResolve(scope);
  const placeholder = a2uiDisplayString(resolve(component.placeholder)) || undefined;
  const text = a2uiDisplayString(field.value);
  const shared = {
    id: field.id,
    placeholder,
    readOnly: !field.editable,
    "aria-invalid": field.invalid || undefined,
    "aria-describedby": field.invalid ? field.errorId : undefined,
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {field.label ? <Label htmlFor={field.id}>{field.label}</Label> : null}
      {component.variant === "longText" ? (
        <Textarea {...shared} value={text} onChange={(event) => field.write(event.target.value)} />
      ) : (
        <Input
          {...shared}
          type={
            component.variant === "number"
              ? "number"
              : component.variant === "obscured"
                ? "password"
                : "text"
          }
          value={text}
          onValueChange={(next) => field.write(next)}
        />
      )}
      {field.error}
    </div>
  );
}

function A2uiCheckBox({ component, scope }: LeafProps) {
  const field = useFieldState(component, scope);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Checkbox
          id={field.id}
          checked={coerceA2uiBoolean(field.value)}
          disabled={!field.editable}
          aria-invalid={field.invalid || undefined}
          aria-describedby={field.invalid ? field.errorId : undefined}
          onCheckedChange={(checked) => field.write(checked === true)}
        />
        <Label htmlFor={field.id}>{field.label}</Label>
      </div>
      {field.error}
    </div>
  );
}

function A2uiChoicePicker({ component, scope }: LeafProps) {
  const gt = useGT();
  const field = useFieldState(component, scope);
  const resolve = useResolve(scope);
  const [filter, setFilter] = useState("");
  const selected = Array.isArray(field.value)
    ? field.value.filter((entry): entry is string => typeof entry === "string")
    : [];
  const multiple = component.variant === "multipleSelection";
  const options = (Array.isArray(component.options) ? component.options : [])
    .filter(isA2uiRecord)
    .map((option) => ({
      value: String(option.value),
      label: a2uiDisplayString(resolve(option.label)),
    }))
    .filter((option) => option.label.toLowerCase().includes(filter.trim().toLowerCase()));
  const groupLabelId = `${field.id}-label`;
  let picker: ReactNode;
  if (component.displayStyle === "chips") {
    picker = (
      <ToggleGroup
        variant="default"
        multiple={multiple}
        value={selected}
        disabled={!field.editable}
        aria-labelledby={field.label ? groupLabelId : undefined}
        onValueChange={(next: unknown[]) =>
          field.write(next.filter((entry): entry is string => typeof entry === "string"))
        }
        className="flex-wrap"
      >
        {options.map((option) => (
          <Toggle key={option.value} value={option.value} size="sm">
            {option.label}
          </Toggle>
        ))}
      </ToggleGroup>
    );
  } else if (multiple) {
    picker = (
      <div
        role="group"
        aria-labelledby={field.label ? groupLabelId : undefined}
        className="flex flex-col gap-1.5"
      >
        {options.map((option, optionIndex) => {
          const optionId = `${field.id}-option-${optionIndex}`;
          return (
            <div key={option.value} className="flex items-center gap-2">
              <Checkbox
                id={optionId}
                checked={selected.includes(option.value)}
                disabled={!field.editable}
                onCheckedChange={(checked) =>
                  field.write(
                    checked === true
                      ? [...selected.filter((entry) => entry !== option.value), option.value]
                      : selected.filter((entry) => entry !== option.value),
                  )
                }
              />
              <Label htmlFor={optionId}>{option.label}</Label>
            </div>
          );
        })}
      </div>
    );
  } else {
    picker = (
      <RadioGroup
        value={selected[0] ?? ""}
        disabled={!field.editable}
        aria-labelledby={field.label ? groupLabelId : undefined}
        onValueChange={(next) => field.write(typeof next === "string" ? [next] : [])}
      >
        {options.map((option, optionIndex) => {
          const optionId = `${field.id}-option-${optionIndex}`;
          return (
            <div key={option.value} className="flex items-center gap-2">
              <Radio id={optionId} value={option.value} />
              <Label htmlFor={optionId}>{option.label}</Label>
            </div>
          );
        })}
      </RadioGroup>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {field.label ? (
        <span id={groupLabelId} className="font-medium text-sm">
          {field.label}
        </span>
      ) : null}
      {component.filterable === true ? (
        <Input
          type="search"
          size="sm"
          value={filter}
          placeholder={gt`Filter options`}
          aria-label={gt`Filter options`}
          onValueChange={setFilter}
        />
      ) : null}
      {picker}
      {field.error}
    </div>
  );
}

function A2uiSlider({ component, scope }: LeafProps) {
  const field = useFieldState(component, scope);
  const min = typeof component.min === "number" ? component.min : 0;
  const max = typeof component.max === "number" ? component.max : 100;
  const steps = typeof component.steps === "number" && component.steps > 0 ? component.steps : 0;
  const number = parseA2uiNumber(field.value);
  const value = Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : min;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        {field.label ? <Label htmlFor={field.id}>{field.label}</Label> : <span />}
        <span className="text-muted-foreground text-xs tabular-nums">{value}</span>
      </div>
      {/* A range slider has no T3 primitive; the native control keeps keyboard and screen reader support. */}
      <input
        id={field.id}
        type="range"
        min={min}
        max={max}
        step={steps > 0 ? (max - min) / steps : "any"}
        value={value}
        disabled={!field.editable}
        aria-invalid={field.invalid || undefined}
        onChange={(event) => field.write(Number(event.target.value))}
        className="w-full accent-primary"
      />
      {field.error}
    </div>
  );
}

/** Fits an ISO value to what a native date, time or datetime-local input accepts. */
function dateInputValue(value: unknown, type: "date" | "time" | "datetime-local"): string {
  const text = a2uiDisplayString(value);
  if (type === "date") return text.slice(0, 10);
  if (type === "time") return /T(\d{2}:\d{2})/.exec(text)?.[1] ?? text.slice(0, 5);
  return text.slice(0, 16);
}

function A2uiDateTimeInput({ component, scope }: LeafProps) {
  const field = useFieldState(component, scope);
  const resolve = useResolve(scope);
  const type = a2uiDateInputType(component);
  const bound = (value: unknown) =>
    value === undefined ? undefined : dateInputValue(resolve(value), type) || undefined;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {field.label ? <Label htmlFor={field.id}>{field.label}</Label> : null}
      <Input
        id={field.id}
        type={type}
        value={dateInputValue(field.value, type)}
        min={bound(component.min)}
        max={bound(component.max)}
        readOnly={!field.editable}
        aria-invalid={field.invalid || undefined}
        aria-describedby={field.invalid ? field.errorId : undefined}
        onValueChange={(next) => field.write(next)}
      />
      {field.error}
    </div>
  );
}
