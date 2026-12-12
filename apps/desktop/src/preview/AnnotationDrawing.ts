import type { PreviewAnnotationPoint, PreviewAnnotationStrokeTarget } from "@t3tools/contracts";
import {
  beginStroke,
  moveStroke,
  endStroke,
  changeDrawing,
  drawingHistory,
  drawingShortcut,
  DRAWING_ICONS,
  DRAWING_TOOLS,
  LABEL_FONT_FAMILY,
  LABEL_FONT_WEIGHT,
  LABEL_SCREEN_SIZE,
  PRIMARY_COLOR,
  STROKE_COLORS,
  labelColors,
  labelOutlineWidth,
  positionLabel,
  type ActiveStroke,
  type DrawingTool,
  type LabelDraft,
} from "@t3tools/shared/annotationDrawing";
import { createSvg } from "./SvgIcon.ts";

export type AnnotationTool = DrawingTool | "select" | "marquee";

interface DrawingMark {
  readonly target: PreviewAnnotationStrokeTarget;
  readonly node: SVGElement;
  readonly outline: boolean;
}

const tools = {
  select: ["Select", "Select elements (V)"],
  marquee: ["Region", "Draw a region or marquee-select elements (M)"],
  draw: ["Draw", "Draw freehand (D)"],
  arrow: ["Arrow", "Draw an arrow (A)"],
  rectangle: ["Rectangle", "Draw a rectangle (R)"],
  text: ["Text", "Add a text label (T)"],
  erase: ["Erase", "Erase a stroke or remove an annotation target (E)"],
} as const;
const icons = {
  ...DRAWING_ICONS,
  select: "m4 4 16 6-7 3-3 7Z M13 13l7 7",
  marquee: "M8 4H4v4m8-4h1m3 0h4v4m0 4v1m0 3v4h-4m-4 0h-1m-3 0H4v-4m0-4v-1",
};
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

export function createAnnotationDrawing(options: {
  root: HTMLElement;
  toolbar: HTMLElement;
  svg: SVGSVGElement;
  primary: () => string;
  nextId: () => string;
  onChange: () => void;
  onTool: (tool: AnnotationTool) => void;
}) {
  const { toolbar, svg } = options;
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  let history = drawingHistory<DrawingMark>();
  let active: ActiveStroke | null = null;
  let tool: AnnotationTool = document.contentType === "application/pdf" ? "marquee" : "select";
  let color = PRIMARY_COLOR;
  let draft: LabelDraft | null = null;
  const input = document.createElement("input");
  input.type = "text";
  input.hidden = true;
  input.placeholder = "Text label";
  input.setAttribute("aria-label", "Text label");
  input.className =
    "pointer-events-auto fixed z-20 h-8 w-48 rounded-md border border-border bg-popover px-2 text-sm text-popover-foreground shadow-lg";
  options.root.appendChild(input);
  const labelPreview = document.createElementNS("http://www.w3.org/2000/svg", "text");
  const buttons = new Map<AnnotationTool, HTMLButtonElement>();
  const swatches = new Map<string, HTMLButtonElement>();

  const button = (name: keyof typeof icons, title: string) => {
    const control = document.createElement("button");
    control.type = "button";
    control.title = title;
    control.setAttribute("aria-label", title);
    control.className =
      "inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-1.5 font-sans text-sm font-medium hover:bg-accent disabled:pointer-events-none disabled:opacity-60 sm:h-7 sm:min-w-7";
    control.appendChild(
      createSvg(document, [
        "svg",
        {
          width: "16",
          height: "16",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "aria-hidden": "true",
        },
        [["path", { d: icons[name] }]],
      ]),
    );
    return control;
  };
  const undo = button("undo", "Undo");
  const redo = button("redo", "Redo");
  const refresh = () => {
    for (const [name, control] of buttons) {
      control.setAttribute("aria-pressed", String(tool === name));
      control.classList.toggle("bg-input/64", tool === name);
    }
    for (const [value, control] of swatches) {
      control.setAttribute("aria-checked", String(value === color));
      control.classList.toggle("bg-accent", value === color);
    }
    undo.disabled = !draft && !history.past.length;
    redo.disabled = !!draft || !history.future.length;
  };
  const commit = (action: readonly DrawingMark[] | "undo" | "redo") => {
    const next = changeDrawing(history, action);
    if (next === history) return;
    history = next;
    svg.replaceChildren(...history.present.map((mark) => mark.node));
    refresh();
    options.onChange();
  };
  const updateLabel = () => {
    if (!draft) return;
    const colors = labelColors(color, options.primary());
    const mark = positionLabel({ ...draft, ...colors }, input.value, viewport(), 0);
    draft = { ...draft, ...colors, mark };
    if (!mark) {
      labelPreview.remove();
      return;
    }
    labelPreview.textContent = mark.text;
    labelPreview.setAttribute("x", String(mark.x));
    labelPreview.setAttribute("y", String(mark.y));
    labelPreview.setAttribute("fill", mark.color);
    labelPreview.setAttribute("stroke", mark.outline);
    labelPreview.setAttribute("stroke-width", String(labelOutlineWidth(mark.size)));
    labelPreview.setAttribute("font-family", LABEL_FONT_FAMILY);
    labelPreview.setAttribute("font-size", String(mark.size));
    labelPreview.setAttribute("font-weight", String(LABEL_FONT_WEIGHT));
    labelPreview.style.paintOrder = "stroke";
    labelPreview.style.whiteSpace = "pre";
    svg.appendChild(labelPreview);
  };
  input.addEventListener("input", updateLabel);
  const finishLabel = (save: boolean) => {
    if (!draft) return;
    const { mark, anchor } = draft;
    draft = null;
    input.hidden = true;
    labelPreview.remove();
    if (save && mark) {
      const target = {
        id: options.nextId(),
        color: mark.color,
        width: labelOutlineWidth(mark.size),
        points: [anchor],
        bounds: mark.bounds,
      };
      commit([
        ...history.present,
        { target, node: labelPreview.cloneNode(true) as SVGElement, outline: false },
      ]);
    } else refresh();
  };
  const choose = (next: AnnotationTool) => {
    if (active) return;
    finishLabel(true);
    tool = next;
    refresh();
    options.onTool(tool);
  };
  const step = (action: "undo" | "redo") => {
    if (active) return;
    if (draft) finishLabel(false);
    else commit(action);
  };
  const group = toolbar.appendChild(document.createElement("div"));
  group.className = "flex flex-wrap items-center justify-center gap-0.5";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Drawing tool");
  for (const name of ["select", "marquee", ...DRAWING_TOOLS] as const) {
    if (name === "select" && document.contentType === "application/pdf") continue;
    const [label, title] = tools[name];
    const control = group.appendChild(button(name, title));
    const caption = control.appendChild(document.createElement("span"));
    caption.className = "max-lg:sr-only";
    caption.textContent = label;
    control.addEventListener("click", () => choose(name));
    buttons.set(name, control);
  }
  const palette = toolbar.appendChild(document.createElement("div"));
  palette.className = "flex items-center px-1";
  palette.setAttribute("role", "radiogroup");
  palette.setAttribute("aria-label", "Stroke color");
  const names = ["Theme color", "Red", "Orange", "Green", "White", "Black"];
  for (const [index, value] of STROKE_COLORS.entries()) {
    const control = palette.appendChild(document.createElement("button"));
    control.type = "button";
    control.className =
      "flex size-7 cursor-pointer items-center justify-center rounded-md hover:bg-accent";
    control.setAttribute("role", "radio");
    control.setAttribute("aria-label", names[index]!);
    control.title = names[index]!;
    const dot = control.appendChild(document.createElement("span"));
    dot.className =
      "size-4 rounded-full ring-1 ring-foreground/20 ring-inset forced-color-adjust-none";
    dot.style.background = value === PRIMARY_COLOR ? "var(--t3-primary)" : value;
    control.addEventListener("click", () => {
      color = value;
      if (tool === "erase" || tool === "select" || tool === "marquee") choose("draw");
      if (draft) {
        updateLabel();
        input.focus({ preventScroll: true });
      }
      refresh();
    });
    swatches.set(value, control);
  }
  const actions = toolbar.appendChild(document.createElement("div"));
  actions.className = "flex items-center gap-0.5";
  actions.append(undo, redo);
  undo.addEventListener("click", () => step("undo"));
  redo.addEventListener("click", () => step("redo"));
  choose(tool);

  return {
    get tool() {
      return tool;
    },
    get active() {
      return active !== null;
    },
    editingLabel(focused: Element | null) {
      return draft !== null && focused === input;
    },
    cancelStroke() {
      active?.group.remove();
      active = null;
    },
    get marks() {
      return history.present;
    },
    finishLabel: () => finishLabel(true),
    key(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return false;
      if (draft && (event.key === "Escape" || event.key === "Enter")) {
        finishLabel(event.key === "Enter");
        buttons.get(tool)?.focus({ preventScroll: true });
        return true;
      }
      const shortcut = drawingShortcut(event);
      if (shortcut === "undo" || shortcut === "redo") step(shortcut);
      else if (shortcut) choose(shortcut);
      else if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
      else if (event.key === "v" && buttons.has("select")) choose("select");
      else if (event.key === "m") choose("marquee");
      else return false;
      return true;
    },
    erase(point: PreviewAnnotationPoint) {
      const index = history.present.findLastIndex(({ target, node, outline }) => {
        if (outline && node instanceof SVGPathElement) return node.isPointInStroke(point);
        const { x, y, width, height } = target.bounds;
        return point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
      });
      if (index < 0) return false;
      commit(history.present.filter((_, candidate) => candidate !== index));
      return true;
    },
    begin(pointerId: number, point: PreviewAnnotationPoint) {
      finishLabel(true);
      if (tool === "text") {
        draft = {
          anchor: point,
          size: LABEL_SCREEN_SIZE,
          ...labelColors(color, options.primary()),
          input: "",
          mark: null,
        };
        input.value = "";
        input.hidden = false;
        input.style.left = `clamp(0px, ${point.x}px, 100vw - 12rem)`;
        input.style.top = `${point.y > window.innerHeight / 2 ? point.y - 36 : point.y + 28}px`;
        input.focus({ preventScroll: true });
        refresh();
      } else if (tool !== "erase" && tool !== "select" && tool !== "marquee") {
        active = beginStroke(
          svg,
          tool,
          pointerId,
          point,
          color === PRIMARY_COLOR ? options.primary() : color,
        );
      }
    },
    move(event: PointerEvent) {
      if (active?.pointerId === event.pointerId)
        moveStroke(active, { x: event.clientX, y: event.clientY }, viewport());
    },
    end(event: PointerEvent) {
      if (!active || active.pointerId !== event.pointerId) return;
      const stroke = endStroke(active, { x: event.clientX, y: event.clientY }, viewport());
      active = null;
      if (!stroke || event.type !== "pointerup") return;
      const { kind, path, ...data } = stroke;
      const target = { ...data, id: options.nextId() };
      const node = createSvg(document, [
        "path",
        { d: path, stroke: stroke.color, "stroke-width": String(stroke.width) },
      ]);
      commit([...history.present, { target, node, outline: kind !== "draw" }]);
    },
  };
}
