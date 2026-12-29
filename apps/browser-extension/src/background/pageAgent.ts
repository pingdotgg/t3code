// Runs inside an agent tab: the browser serializes it with `toString()`, so it reads nothing
// outside its own body and returns only JSON. A command never carries `null`, which Chromium
// drops from an injected function's arguments.

export interface ElementTarget {
  /** `aria-ref=<ref>` from the last snapshot, or a `role=`, `text=` or `css=` selector. */
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
}

export type PageCommand =
  | { readonly kind: "snapshot" }
  | { readonly kind: "measure" }
  | {
      readonly kind: "locate";
      readonly target: ElementTarget;
      /** Fails unless a click at the answered point reaches the element. */
      readonly reachable?: boolean;
    }
  | {
      readonly kind: "pointer";
      readonly action: "click" | "hover";
      readonly x: number;
      readonly y: number;
      readonly button: "left" | "right" | "middle";
      readonly clickCount: number;
    }
  | { readonly kind: "focus"; readonly target?: ElementTarget; readonly clear: boolean }
  | { readonly kind: "insertText"; readonly text: string }
  | { readonly kind: "key"; readonly key: string; readonly modifiers: ReadonlyArray<string> }
  | {
      readonly kind: "scroll";
      readonly target?: ElementTarget;
      readonly deltaX: number;
      readonly deltaY: number;
    }
  | {
      readonly kind: "select";
      readonly target: ElementTarget;
      readonly values: ReadonlyArray<string>;
    }
  | {
      readonly kind: "waitFor";
      readonly target?: ElementTarget;
      readonly text?: string;
      readonly urlIncludes?: string;
    };

export type PageFailure =
  | "invalid-selector"
  | "stale-ref"
  | "not-found"
  | "not-editable"
  /** Another element is on top of the one asked for. */
  | "covered"
  /** A `<select>` has no such option to choose. */
  | "no-option"
  /** The document is not of the site the request was admitted for. */
  | "moved";

export type PageResult =
  | { readonly ok: false; readonly failure: PageFailure; readonly message: string }
  | {
      readonly ok: true;
      readonly url: string;
      readonly title: string;
      readonly width: number;
      readonly height: number;
      readonly devicePixelRatio: number;
      /** `snapshot` only. */
      readonly visibleText?: string;
      readonly accessibilityTree?: string;
      /** `locate` only: the element's centre in the viewport, after it scrolled into view. */
      readonly x?: number;
      readonly y?: number;
      /** `select` only. */
      readonly selected?: ReadonlyArray<string>;
      /** `waitFor` only. */
      readonly matched?: boolean;
      /** `scroll` only: where the page, and the element that took the delta, are scrolled to. */
      readonly scroll?: PageScroll;
    };

export interface PageScroll {
  /** Whether anything moved. */
  readonly scrolled: boolean;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly container?: { readonly scrollLeft: number; readonly scrollTop: number };
}

/** `origin` is the site the thread may act on; a document of any other refuses the command. */
export function pageAgent(command: PageCommand, origin: string): PageResult {
  if (location.origin !== origin) {
    return { ok: false, failure: "moved", message: "The tab went to another site." };
  }
  const REFS = "__t3AgentRefs";
  const store = window as unknown as Record<string, Map<string, Element> | undefined>;

  const fail = (failure: PageFailure, message: string): PageResult => ({
    ok: false,
    failure,
    message,
  });
  const done = (extra: object = {}): PageResult => ({
    ok: true,
    url: location.href,
    title: document.title,
    width: Math.max(1, Math.round(window.innerWidth)),
    height: Math.max(1, Math.round(window.innerHeight)),
    devicePixelRatio: window.devicePixelRatio || 1,
    ...extra,
  });

  const clean = (text: string | null | undefined, max: number) =>
    (text ?? "")
      .replace(/data:[^;\s"')]+;base64,[A-Za-z0-9+/=]{32,}/g, "data:<redacted>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  const INTERACTIVE = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "checkbox",
    "radio",
    "switch",
    "slider",
    "spinbutton",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "treeitem",
  ]);
  const STRUCTURE = new Set([
    "heading",
    "navigation",
    "main",
    "banner",
    "contentinfo",
    "form",
    "dialog",
    "alertdialog",
    "alert",
    "status",
    "table",
    "row",
    "cell",
    "img",
    "list",
    "listitem",
  ]);
  const TAG_ROLES: Record<string, string> = {
    BUTTON: "button",
    SUMMARY: "button",
    TEXTAREA: "textbox",
    OPTION: "option",
    NAV: "navigation",
    MAIN: "main",
    HEADER: "banner",
    FOOTER: "contentinfo",
    FORM: "form",
    DIALOG: "dialog",
    TABLE: "table",
    TR: "row",
    TD: "cell",
    TH: "cell",
    UL: "list",
    OL: "list",
    LI: "listitem",
    IMG: "img",
  };
  const INPUT_ROLES: Record<string, string> = {
    hidden: "",
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    range: "slider",
    number: "spinbutton",
    search: "searchbox",
  };

  const roleOf = (element: Element): string => {
    const explicit = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0]?.toLowerCase();
    if (explicit && (INTERACTIVE.has(explicit) || STRUCTURE.has(explicit))) return explicit;
    const tag = element.tagName;
    if (tag === "A") return element.hasAttribute("href") ? "link" : "";
    if (tag === "INPUT") return INPUT_ROLES[(element as HTMLInputElement).type] ?? "textbox";
    if (tag === "SELECT") {
      const select = element as HTMLSelectElement;
      return select.multiple || select.size > 1 ? "listbox" : "combobox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    const known = TAG_ROLES[tag];
    if (known !== undefined) return known;
    return (element as HTMLElement).isContentEditable ? "textbox" : "";
  };

  const nameOf = (element: Element): string => {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (clean(text, 140)) return clean(text, 140);
    }
    const label = element.getAttribute("aria-label");
    if (clean(label, 140)) return clean(label, 140);
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      const labels = Array.from(element.labels ?? [], (node) => node.textContent ?? "").join(" ");
      if (clean(labels, 140)) return clean(labels, 140);
      if (element instanceof HTMLInputElement && /^(submit|button|reset)$/.test(element.type)) {
        return clean(element.value, 140);
      }
      return clean(element.getAttribute("placeholder") ?? element.getAttribute("title"), 140);
    }
    const alt = element.getAttribute("alt") ?? element.getAttribute("title");
    if (clean(alt, 140)) return clean(alt, 140);
    return clean((element as HTMLElement).innerText ?? element.textContent, 140);
  };

  const valueOf = (element: Element): string => {
    if (element instanceof HTMLInputElement) {
      if (element.type === "password") return "";
      if (element.type === "checkbox" || element.type === "radio") {
        return element.checked ? "checked" : "unchecked";
      }
      return /^(submit|button|reset|image)$/.test(element.type) ? "" : clean(element.value, 120);
    }
    if (element instanceof HTMLTextAreaElement) return clean(element.value, 120);
    if (element instanceof HTMLSelectElement) {
      return clean(Array.from(element.selectedOptions, (option) => option.text).join(", "), 120);
    }
    return "";
  };

  const isHidden = (element: Element): boolean => {
    if (element.getAttribute("aria-hidden") === "true" || (element as HTMLElement).hidden) {
      return true;
    }
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden";
  };

  const hasBox = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  /** Whether everything inside is hidden too. A child of a `visibility: hidden` parent may show. */
  const hidesInside = (element: Element): boolean =>
    isHidden(element) &&
    (element.getAttribute("aria-hidden") === "true" ||
      Boolean((element as HTMLElement).hidden) ||
      getComputedStyle(element).display === "none");

  /** Every element under `root` outside hidden subtrees, through open shadow roots. */
  const descendants = (root: ParentNode): Array<Element> => {
    const found: Array<Element> = [];
    const visit = (parent: ParentNode) => {
      for (const child of Array.from(parent.children)) {
        if (hidesInside(child)) continue;
        found.push(child);
        visit(child);
        if (child.shadowRoot) visit(child.shadowRoot);
      }
    };
    visit(root);
    return found;
  };

  const snapshot = (): PageResult => {
    const refs = new Map<string, Element>();
    store[REFS] = refs;
    // Each snapshot numbers its elements from one, so a ref carries the snapshot it is of:
    // one from an earlier snapshot names nothing here, rather than another element.
    // oxlint-disable-next-line effecttsgo/global-random -- runs in the page, where there is no Effect
    const generation = Math.random().toString(36).slice(2, 6);
    const lines: Array<string> = [];
    let size = 0;
    const visit = (element: Element, depth: number) => {
      if (size > 60_000) return;
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(element.tagName) || hidesInside(element)) {
        return;
      }
      const role = roleOf(element);
      const interactive = INTERACTIVE.has(role);
      let next = depth;
      if ((interactive || STRUCTURE.has(role)) && !isHidden(element) && hasBox(element)) {
        const name = nameOf(element);
        if (interactive || name) {
          const value = valueOf(element);
          let line = `${"  ".repeat(Math.min(depth, 12))}- ${role}`;
          if (name) line += ` ${JSON.stringify(name)}`;
          if (value) line += ` value=${JSON.stringify(value)}`;
          if (interactive) {
            const ref = `s${generation}e${refs.size + 1}`;
            refs.set(ref, element);
            line += ` [ref=${ref}]`;
          }
          lines.push(line);
          size += line.length + 1;
          next = depth + 1;
        }
      }
      for (const child of Array.from(element.children)) visit(child, next);
      if (element.shadowRoot) {
        for (const child of Array.from(element.shadowRoot.children)) visit(child, next);
      }
    };
    if (document.body) visit(document.body, 0);
    return done({
      visibleText: (document.body?.innerText ?? "")
        .replace(/data:[^;\s"')]+;base64,[A-Za-z0-9+/=]{32,}/g, "data:<redacted>")
        .slice(0, 20_000),
      accessibilityTree: lines.join("\n"),
    });
  };

  /** The first one drawn on the page: a collapsed twin of a control often precedes it. */
  const firstDrawn = (elements: ReadonlyArray<Element>) => elements.find(hasBox) ?? elements[0];

  const find = (target: ElementTarget): Element | PageResult => {
    const locator = target.locator?.trim();
    const ref = locator === undefined ? null : /^aria-ref\s*=\s*(\S+)$/.exec(locator);
    if (ref) {
      const element = store[REFS]?.get(ref[1] ?? "");
      return element?.isConnected
        ? element
        : fail(
            "stale-ref",
            `Element ref ${ref[1]} is not of the latest snapshot. Take a new snapshot and use its refs.`,
          );
    }
    const role =
      locator === undefined ? null : /^role\s*=\s*([\w-]+)(?:\[name=(.+)\])?$/.exec(locator);
    if (role) {
      const wanted = role[2]?.trim().replace(/^(["'])(.*)\1$/, "$2");
      const match = firstDrawn(
        descendants(document).filter(
          (element) =>
            roleOf(element) === role[1] &&
            !isHidden(element) &&
            (wanted === undefined || nameOf(element) === wanted),
        ),
      );
      return match ?? fail("not-found", `No ${role[1]} matches ${locator}.`);
    }
    const text = locator === undefined ? null : /^text\s*=\s*(.+)$/.exec(locator);
    if (text) {
      const wanted = (text[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
      const reached = descendants(document);
      const shown = new Set<Node>(reached.filter((element) => !isHidden(element)));
      const inside = new Set<Node>(reached);
      /** `textContent` without what is hidden. */
      const shownText = (parent: Node): string =>
        Array.from(parent.childNodes, (node) => {
          if (node.nodeType === Node.TEXT_NODE)
            return shown.has(parent) ? (node.nodeValue ?? "") : "";
          return inside.has(node) ? shownText(node) : "";
        }).join("");
      const holding = reached.filter(
        (element) =>
          shown.has(element) &&
          clean(element.textContent, 10_000).includes(wanted) &&
          clean(shownText(element), 10_000).includes(wanted),
      );
      const outer = new Set<Element>();
      for (const element of holding) {
        for (let node = element.parentElement; node !== null; node = node.parentElement) {
          if (outer.has(node)) break;
          outer.add(node);
        }
      }
      // The innermost element that holds the text, as a person would point at it.
      const match = firstDrawn(holding.filter((element) => !outer.has(element)));
      return match ?? fail("not-found", `No element shows the text ${JSON.stringify(wanted)}.`);
    }
    const css = target.selector?.trim() ?? locator?.replace(/^css\s*=\s*/, "") ?? "";
    try {
      const matching = Array.from(document.querySelectorAll(css));
      return (
        matching.find((element) => hasBox(element) && !isHidden(element)) ??
        matching[0] ??
        fail("not-found", `No element matches ${JSON.stringify(css)}.`)
      );
    } catch {
      return fail("invalid-selector", `${JSON.stringify(css)} is not a selector.`);
    }
  };

  const isEditable = (element: Element | null): element is HTMLElement =>
    ((element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement &&
        !/^(button|submit|reset|image|checkbox|radio|range|color|file|hidden)$/.test(
          element.type,
        ))) &&
      !element.matches(":disabled") &&
      !element.readOnly) ||
    (element instanceof HTMLElement && element.isContentEditable);

  /** The focused element, inside shadow roots too, where `document.activeElement` is their host. */
  const focused = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element;
  };

  // "instant" overrides a page's `scroll-behavior: smooth`, which would still be moving the
  // element when its position is read.
  const reveal = (element: Element) =>
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });

  const topmostAt = (x: number, y: number) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  const parentOf = (node: Node): Node | null =>
    node instanceof ShadowRoot ? node.host : ((node as Element).assignedSlot ?? node.parentNode);

  /** The button, link or other control `element` is, or is part of. */
  const controlOf = (element: Element) => {
    for (let node: Node | null = element; node !== null; node = parentOf(node)) {
      if (node instanceof Element && INTERACTIVE.has(roleOf(node))) return node;
    }
    return null;
  };

  /** Whether a click on `hit` is a click on `element`: it is inside it, or shares its label. */
  const reaches = (hit: Element, element: Element) => {
    // Part of a control that takes no clicks of its own leaves them to that control.
    if (getComputedStyle(element).pointerEvents === "none") {
      const control = controlOf(element);
      if (control !== null && control === controlOf(hit)) return true;
    }
    for (let node: Node | null = hit; node !== null;) {
      if (node === element) return true;
      if (node instanceof HTMLLabelElement && node.control === element) return true;
      node = parentOf(node);
    }
    return element instanceof HTMLLabelElement && element.control === hit;
  };

  const setValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    // Frameworks that track the value property only hear the prototype's own setter.
    const prototype =
      element instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  };

  const insert = (element: HTMLElement, text: string) => {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      let start = element.value.length;
      let end = start;
      try {
        start = element.selectionStart ?? start;
        end = element.selectionEnd ?? end;
      } catch {
        // Inputs such as `type=email` have no selection; the text goes at the end.
      }
      setValue(element, element.value.slice(0, start) + text + element.value.slice(end));
      try {
        element.setSelectionRange(start + text.length, start + text.length);
      } catch {
        // As above.
      }
    } else {
      document.execCommand("insertText", false, text);
    }
  };

  switch (command.kind) {
    case "snapshot":
      return snapshot();

    case "locate": {
      const element = find(command.target);
      if (!(element instanceof Element)) return element;
      reveal(element);
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return fail("not-found", "The element is not visible.");
      }
      const center = (box: DOMRect) => ({
        x: box.left + box.width / 2,
        y: box.top + box.height / 2,
      });
      if (command.reachable !== true) return done(center(rect));
      // The middle of a link that wraps can lie outside it, so each of its lines is tried too.
      const points = [rect, ...Array.from(element.getClientRects())].map(center);
      const open = points.find(({ x, y }) => {
        const hit = topmostAt(x, y);
        return hit !== null && reaches(hit, element);
      });
      if (open !== undefined) return done(open);
      const cover = topmostAt(points[0]!.x, points[0]!.y);
      return fail(
        "covered",
        cover === null
          ? "The element is outside the part of the page that can be clicked."
          : `Another element covers it: ${roleOf(cover) || cover.tagName.toLowerCase()} ${JSON.stringify(clean(nameOf(cover) || cover.textContent, 80))}. Close or scroll past that first.`,
      );
    }

    case "pointer": {
      const element = topmostAt(command.x, command.y);
      if (element === null) return fail("not-found", "Nothing is at that point.");
      const button = command.button === "right" ? 2 : command.button === "middle" ? 1 : 0;
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: command.x,
        clientY: command.y,
        button,
      };
      const fire = (type: string, extra: object = {}, target: Element = element) =>
        target.dispatchEvent(
          type.startsWith("pointer")
            ? new PointerEvent(type, { ...init, pointerType: "mouse", isPrimary: true, ...extra })
            : new MouseEvent(type, { ...init, ...extra }),
        );
      fire("pointerover");
      fire("mouseover");
      fire("pointerenter", { bubbles: false });
      fire("mouseenter", { bubbles: false });
      fire("pointermove");
      fire("mousemove");
      if (command.action === "hover") return done();
      const buttons = button === 2 ? 2 : button === 1 ? 4 : 1;
      let last: Element | undefined;
      for (let detail = 1; detail <= command.clickCount; detail++) {
        // A click can put something else under the pointer, which then gets the next one.
        const hit = topmostAt(command.x, command.y);
        if (hit === null) break;
        fire("pointerdown", { buttons }, hit);
        fire("mousedown", { detail, buttons }, hit);
        hit
          .closest<HTMLElement>("a[href],button,input,textarea,select,[tabindex],[contenteditable]")
          ?.focus({ preventScroll: true });
        fire("pointerup", {}, hit);
        fire("mouseup", { detail }, hit);
        if (button === 2) fire("contextmenu", {}, hit);
        else if (button === 1) fire("auxclick", { detail }, hit);
        // A disabled control gets no click, which an event sent to it by script would be.
        else if (hit.closest("button:disabled,input:disabled,select:disabled,textarea:disabled")) {
          continue;
        } else {
          fire("click", { detail }, hit);
          if (detail === 2 && hit === last) fire("dblclick", { detail }, hit);
        }
        last = hit;
      }
      return done();
    }

    case "focus": {
      const before = focused();
      let element = before;
      if (command.target !== undefined) {
        const found = find(command.target);
        if (!(found instanceof Element)) return found;
        element = found;
      }
      if (!isEditable(element)) return fail("not-editable", "The target does not take text.");
      if (command.target !== undefined) {
        reveal(element);
        // Part of an editor takes no focus of its own; the editor around it does.
        let field: HTMLElement = element;
        while (field.isContentEditable && field.parentElement?.isContentEditable) {
          field = field.parentElement;
        }
        field.focus({ preventScroll: true });
        const active = focused();
        if (active !== field) {
          return fail("not-editable", "The target did not take the focus, so nothing was typed.");
        }
        // A field that just got the focus can have its caret at the start; text goes at the end.
        if (active !== before && !command.clear) {
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            try {
              element.setSelectionRange(element.value.length, element.value.length);
            } catch {
              // Inputs such as `type=email` have no selection to set. A new value moves the caret
              // to its end, and the page hears nothing of one that is put straight back.
              const { value } = element;
              element.value = "";
              element.value = value;
            }
          } else {
            const selection = getSelection();
            selection?.selectAllChildren(element);
            selection?.collapseToEnd();
          }
        }
      }
      if (command.clear) {
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          setValue(element, "");
        } else {
          document.execCommand("selectAll");
          document.execCommand("delete");
        }
      }
      return done();
    }

    case "insertText": {
      const element = focused();
      if (!isEditable(element))
        return fail("not-editable", "The focused element does not take text.");
      insert(element, command.text);
      return done();
    }

    case "key": {
      const element = focused() ?? document.body;
      const init = {
        key: command.key,
        bubbles: true,
        cancelable: true,
        composed: true,
        altKey: command.modifiers.includes("Alt"),
        ctrlKey: command.modifiers.includes("Control"),
        metaKey: command.modifiers.includes("Meta"),
        shiftKey: command.modifiers.includes("Shift"),
      };
      const isTextField = (field: Element) =>
        field instanceof HTMLInputElement &&
        /^(text|search|tel|url|email|password|number)$/.test(field.type);
      // As browsers do it: through the form's first submit button, or without one only from the
      // form's single text field.
      const submitFrom = (form: HTMLFormElement, field: Element) => {
        const submits = Array.from(
          (form.getRootNode() as ParentNode).querySelectorAll<HTMLButtonElement | HTMLInputElement>(
            "button,input[type=submit],input[type=image]",
          ),
        );
        const button = submits.find((candidate) => {
          return (
            candidate.form === form && candidate.type !== "button" && candidate.type !== "reset"
          );
        });
        if (button !== undefined) return button.click();
        if (isTextField(field) && Array.from(form.elements).filter(isTextField).length === 1) {
          form.requestSubmit();
        }
      };
      const isGroupChosen = (radio: HTMLInputElement) =>
        radio.name !== "" &&
        Array.from(
          (radio.getRootNode() as ParentNode).querySelectorAll<HTMLInputElement>(
            "input[type=radio]:checked",
          ),
        ).some((other) => other.name === radio.name && other.form === radio.form);
      /** What Tab goes to from here: by `tabindex`, then in the page's order, and round again. */
      const nextInTabOrder = (back: boolean): HTMLElement | undefined => {
        const modal = Array.from(document.querySelectorAll("dialog:modal")).at(-1);
        const stops = descendants(modal ?? document).filter(
          (stop): stop is HTMLElement =>
            stop instanceof HTMLElement &&
            (stop.tabIndex >= 0 ||
              (stop.isContentEditable &&
                !stop.hasAttribute("tabindex") &&
                stop.parentElement?.isContentEditable !== true)) &&
            !stop.matches(":disabled") &&
            stop.closest("[inert]") === null &&
            !isHidden(stop) &&
            hasBox(stop) &&
            // Of a group of radio buttons, only the chosen one.
            !(
              stop instanceof HTMLInputElement &&
              stop.type === "radio" &&
              !stop.checked &&
              isGroupChosen(stop)
            ),
        );
        const rank = (stop: HTMLElement) => (stop.tabIndex > 0 ? stop.tabIndex : Infinity);
        const order = stops.toSorted((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
        if (back) order.reverse();
        const from = focused();
        const at = order.findIndex((stop) => stop === from);
        if (at !== -1 || from === null || from === document.body) {
          return order[(at + 1) % order.length];
        }
        // From something Tab itself does not stop at.
        const side = back ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
        return order.find((stop) => (from.compareDocumentPosition(stop) & side) !== 0) ?? order[0];
      };
      const proceed = element.dispatchEvent(new KeyboardEvent("keydown", init));
      const plain = !init.altKey && !init.ctrlKey && !init.metaKey;
      // A scripted key event carries no default action, so the common ones are done by hand.
      if (proceed && plain) {
        if (command.key === "Tab") {
          const next = nextInTabOrder(init.shiftKey);
          next?.focus();
          if (next === undefined || focused() !== next) {
            return fail("not-found", "Tab moved the focus nowhere. Click the field instead.");
          }
          // As a browser does it, so what is typed next replaces what the field holds.
          if (isEditable(next) && next instanceof HTMLInputElement) next.select();
        } else if (
          command.key === "Enter" &&
          element instanceof HTMLInputElement &&
          element.form &&
          roleOf(element) !== "button"
        ) {
          submitFrom(element.form, element);
        } else if (
          (command.key === "Enter" || command.key === " ") &&
          element instanceof HTMLElement &&
          /^(button|link|checkbox|radio|switch|tab|menuitem)$/.test(roleOf(element))
        ) {
          element.click();
        } else if (isEditable(element)) {
          if (command.key.length === 1) insert(element, command.key);
          else if (command.key === "Enter" && !(element instanceof HTMLInputElement)) {
            insert(element, "\n");
          } else if (command.key === "Backspace") {
            if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
              let start = element.value.length;
              let end = start;
              try {
                start = element.selectionStart ?? start;
                end = element.selectionEnd ?? end;
              } catch {
                // As in `insert`.
              }
              if (start === end)
                start -= Array.from(element.value.slice(0, start)).at(-1)?.length ?? 0;
              setValue(element, element.value.slice(0, start) + element.value.slice(end));
              try {
                element.setSelectionRange(start, start);
              } catch {
                // As in `insert`.
              }
            } else {
              document.execCommand("delete");
            }
          }
        }
      }
      (focused() ?? document.body).dispatchEvent(new KeyboardEvent("keyup", init));
      return done();
    }

    case "scroll": {
      const page = () => ({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) });
      // "instant" overrides a page's `scroll-behavior: smooth`, so the position read after is
      // the one the scroll ends at.
      const delta = { left: command.deltaX, top: command.deltaY, behavior: "instant" as const };
      const before = page();
      if (command.target === undefined) {
        window.scrollBy(delta);
        const after = page();
        return done({
          scroll: {
            scrolled: after.x !== before.x || after.y !== before.y,
            scrollX: after.x,
            scrollY: after.y,
          },
        });
      }
      const found = find(command.target);
      if (!(found instanceof Element)) return found;
      // The element itself may not scroll; the nearest ancestor the delta moves takes it, as one
      // that scrolls the other way only, or is at its end, passes a wheel's on.
      const scrolls = (element: Element) => {
        const style = getComputedStyle(element);
        return (
          (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight) ||
          (/(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth)
        );
      };
      let scroller: Element | null = null;
      let from = { left: 0, top: 0 };
      for (let node: Node | null = found; node !== null; node = parentOf(node)) {
        if (!(node instanceof Element) || !scrolls(node)) continue;
        const { scrollLeft, scrollTop } = node;
        node.scrollBy(delta);
        if (node.scrollLeft === scrollLeft && node.scrollTop === scrollTop) continue;
        scroller = node;
        from = { left: scrollLeft, top: scrollTop };
        break;
      }
      const target = scroller ?? document.scrollingElement ?? document.documentElement;
      if (scroller === null) {
        from = { left: target.scrollLeft, top: target.scrollTop };
        target.scrollBy(delta);
      }
      const after = page();
      const container = {
        scrollLeft: Math.round(target.scrollLeft),
        scrollTop: Math.round(target.scrollTop),
      };
      return done({
        scroll: {
          scrolled:
            after.x !== before.x ||
            after.y !== before.y ||
            target.scrollLeft !== from.left ||
            target.scrollTop !== from.top,
          scrollX: after.x,
          scrollY: after.y,
          ...(scroller === null ? {} : { container }),
        },
      });
    }

    case "measure":
      return done();

    case "select": {
      const found = find(command.target);
      if (!(found instanceof Element)) return found;
      if (!(found instanceof HTMLSelectElement)) {
        return fail("not-editable", "The target is not a <select>.");
      }
      if (found.matches(":disabled")) return fail("not-editable", "The <select> is disabled.");
      const options = Array.from(found.options);
      const usable = options.filter(
        (option) => !option.disabled && option.closest("optgroup:disabled") === null,
      );
      // By its label only when it is no option's value: one can be labelled as another's value.
      const chosen = command.values.map(
        (value) =>
          usable.find((option) => option.value === value) ??
          usable.find((option) => option.text.trim() === value.trim()),
      );
      const missing = command.values[chosen.indexOf(undefined)];
      if (missing !== undefined) {
        const names = usable.slice(0, 30).map((option) => JSON.stringify(clean(option.text, 60)));
        return fail(
          "no-option",
          `No option ${JSON.stringify(clean(missing, 60))} can be selected, so nothing changed. Options: ${names.join(", ")}${usable.length > names.length ? ", …" : ""}.`,
        );
      }
      for (const option of options) {
        option.selected = chosen.includes(option);
      }
      // A single select picks an option again once none is selected.
      if (command.values.length === 0) found.selectedIndex = -1;
      found.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      found.dispatchEvent(new Event("change", { bubbles: true }));
      return done({ selected: Array.from(found.selectedOptions, (option) => option.value) });
    }

    case "waitFor": {
      if (command.urlIncludes !== undefined && !location.href.includes(command.urlIncludes)) {
        return done({ matched: false });
      }
      if (command.text !== undefined && !(document.body?.innerText ?? "").includes(command.text)) {
        return done({ matched: false });
      }
      if (command.target !== undefined) {
        const found = find(command.target);
        if (!(found instanceof Element)) {
          return found.ok || found.failure !== "not-found" ? found : done({ matched: false });
        }
        if (isHidden(found) || !hasBox(found)) return done({ matched: false });
      }
      return done({ matched: true });
    }
  }
}
