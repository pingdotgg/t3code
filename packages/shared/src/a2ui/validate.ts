import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MAX_ERRORS,
  A2UI_MAX_MESSAGES,
  A2UI_MAX_SURFACES_PER_CALL,
  A2UI_VERSION,
  BASIC_ICON_NAMES,
  isA2uiIdentifier,
  isA2uiRecord,
  type A2uiAgentMessage,
  type A2uiError,
  type A2uiErrorCode,
} from "./protocol.ts";
import { compileA2uiRegex, isA2uiRegexError } from "./regex.ts";
import { parseJsonPointer } from "./surface.ts";

type Kind =
  | "DynamicString"
  | "DynamicNumber"
  | "DynamicBoolean"
  | "DynamicStringList"
  | "DynamicValue"
  | "ComponentId"
  | "ChildList"
  | "Action"
  | "Tabs"
  | "ChoiceOptions"
  | "IconName"
  | "number"
  | "integer"
  | "nonNegativeInteger"
  | "positiveInteger"
  | "Url"
  | "boolean"
  | "string"
  | "any"
  | "DynamicBooleanList"
  | { readonly enum: ReadonlyArray<string> };

interface ComponentSpec {
  readonly props: Readonly<Record<string, Kind>>;
  readonly required: ReadonlyArray<string>;
  readonly checkable?: boolean;
}

const WEIGHT = { weight: "number" } as const;

const COMPONENTS: Readonly<Record<string, ComponentSpec>> = {
  Text: {
    props: { text: "DynamicString", variant: { enum: ["caption", "body"] }, ...WEIGHT },
    required: ["text"],
  },
  Image: {
    props: {
      url: "DynamicString",
      description: "DynamicString",
      fit: { enum: ["contain", "cover", "fill", "none", "scaleDown"] },
      variant: {
        enum: ["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"],
      },
      ...WEIGHT,
    },
    required: ["url"],
  },
  Icon: { props: { name: "IconName", ...WEIGHT }, required: ["name"] },
  Video: {
    props: { url: "DynamicString", posterUrl: "DynamicString", ...WEIGHT },
    required: ["url"],
  },
  AudioPlayer: {
    props: { url: "DynamicString", description: "DynamicString", ...WEIGHT },
    required: ["url"],
  },
  Row: {
    props: {
      children: "ChildList",
      justify: {
        enum: ["center", "end", "spaceAround", "spaceBetween", "spaceEvenly", "start", "stretch"],
      },
      align: { enum: ["start", "center", "end", "stretch"] },
      ...WEIGHT,
    },
    required: ["children"],
  },
  Column: {
    props: {
      children: "ChildList",
      justify: {
        enum: ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"],
      },
      align: { enum: ["center", "end", "start", "stretch"] },
      ...WEIGHT,
    },
    required: ["children"],
  },
  List: {
    props: {
      children: "ChildList",
      direction: { enum: ["vertical", "horizontal"] },
      align: { enum: ["start", "center", "end", "stretch"] },
      ...WEIGHT,
    },
    required: ["children"],
  },
  Card: { props: { child: "ComponentId", ...WEIGHT }, required: ["child"] },
  Tabs: { props: { tabs: "Tabs", ...WEIGHT }, required: ["tabs"] },
  Modal: {
    props: { trigger: "ComponentId", content: "ComponentId", ...WEIGHT },
    required: ["trigger", "content"],
  },
  Divider: { props: { axis: { enum: ["horizontal", "vertical"] }, ...WEIGHT }, required: [] },
  Button: {
    props: {
      child: "ComponentId",
      variant: { enum: ["default", "primary", "borderless"] },
      action: "Action",
      ...WEIGHT,
    },
    required: ["child", "action"],
    checkable: true,
  },
  TextField: {
    props: {
      label: "DynamicString",
      value: "DynamicString",
      placeholder: "DynamicString",
      variant: { enum: ["longText", "number", "shortText", "obscured"] },
      ...WEIGHT,
    },
    required: ["label", "value"],
    checkable: true,
  },
  CheckBox: {
    props: { label: "DynamicString", value: "DynamicBoolean", ...WEIGHT },
    required: ["label", "value"],
    checkable: true,
  },
  ChoicePicker: {
    props: {
      label: "DynamicString",
      variant: { enum: ["multipleSelection", "mutuallyExclusive"] },
      options: "ChoiceOptions",
      value: "DynamicStringList",
      displayStyle: { enum: ["checkbox", "chips"] },
      filterable: "boolean",
      ...WEIGHT,
    },
    required: ["options", "value"],
    checkable: true,
  },
  Slider: {
    props: {
      label: "DynamicString",
      min: "number",
      max: "number",
      value: "DynamicNumber",
      steps: "positiveInteger",
      ...WEIGHT,
    },
    required: ["value", "max"],
    checkable: true,
  },
  DateTimeInput: {
    props: {
      value: "DynamicString",
      enableDate: "boolean",
      enableTime: "boolean",
      min: "DynamicString",
      max: "DynamicString",
      label: "DynamicString",
      ...WEIGHT,
    },
    required: ["value"],
    checkable: true,
  },
};

interface FunctionSpec {
  readonly args: Readonly<Record<string, Kind>>;
  readonly required: ReadonlyArray<string>;
  /** At least one of these must be given. */
  readonly anyOf?: ReadonlyArray<string>;
  /** Runs only from an action the user triggers. */
  readonly userActivation?: boolean;
}

const FUNCTIONS: Readonly<Record<string, FunctionSpec>> = {
  required: { args: { value: "any" }, required: ["value"] },
  regex: { args: { value: "DynamicString", pattern: "string" }, required: ["value", "pattern"] },
  length: {
    args: { value: "DynamicString", min: "nonNegativeInteger", max: "nonNegativeInteger" },
    required: ["value"],
    anyOf: ["min", "max"],
  },
  numeric: {
    args: { value: "DynamicNumber", min: "number", max: "number" },
    required: ["value"],
    anyOf: ["min", "max"],
  },
  email: { args: { value: "DynamicString" }, required: ["value"] },
  formatString: { args: { value: "DynamicString" }, required: ["value"] },
  formatNumber: {
    args: { value: "DynamicNumber", decimals: "DynamicNumber", grouping: "DynamicBoolean" },
    required: ["value"],
  },
  formatCurrency: {
    args: {
      value: "DynamicNumber",
      currency: "DynamicString",
      decimals: "DynamicNumber",
      grouping: "DynamicBoolean",
    },
    required: ["currency", "value"],
  },
  formatDate: {
    args: { value: "DynamicValue", format: "DynamicString" },
    required: ["format", "value"],
  },
  pluralize: {
    args: {
      value: "DynamicNumber",
      zero: "DynamicString",
      one: "DynamicString",
      two: "DynamicString",
      few: "DynamicString",
      many: "DynamicString",
      other: "DynamicString",
    },
    required: ["value", "other"],
  },
  openUrl: { args: { url: "Url" }, required: ["url"], userActivation: true },
  and: { args: { values: "DynamicBooleanList" }, required: ["values"] },
  or: { args: { values: "DynamicBooleanList" }, required: ["values"] },
  not: { args: { value: "DynamicBoolean" }, required: ["value"] },
  "@index": { args: { offset: "DynamicNumber" }, required: [] },
};

const COMMON_PROPS = new Set(["id", "component", "@catalogId", "@accessibility", "@metadata"]);
// The spec reserves a single leading `@` for protocol directives.
const RESERVED_KEY = /^@([^@]|$)/;
const AGENT_MESSAGE_KEYS = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
  "callRendererFunction",
  "agentFunctionResponse",
] as const;

const describe = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

class Validator {
  readonly errors: A2uiError[] = [];
  private surfaceId: string | undefined;

  private readonly options: { readonly allowCatalogId: (catalogId: string) => boolean };
  constructor(options: { readonly allowCatalogId: (catalogId: string) => boolean }) {
    this.options = options;
  }

  fail(path: string, message: string, code: A2uiErrorCode = "VALIDATION_FAILED") {
    if (this.errors.length >= A2UI_MAX_ERRORS) return;
    this.errors.push({
      code,
      ...(this.surfaceId === undefined ? {} : { surfaceId: this.surfaceId }),
      path,
      message,
    });
  }

  message(value: unknown, path: string) {
    if (!isA2uiRecord(value))
      return this.fail(path, `Expected a message object, got ${describe(value)}.`);
    if (value.version !== A2UI_VERSION) {
      this.fail(`${path}/version`, `"version" must be "${A2UI_VERSION}".`);
    }
    const keys = Object.keys(value).filter((key) => key !== "version");
    const known = keys.filter((key): key is (typeof AGENT_MESSAGE_KEYS)[number] =>
      (AGENT_MESSAGE_KEYS as ReadonlyArray<string>).includes(key),
    );
    if (keys.length !== 1 || known.length !== 1) {
      return this.fail(
        path,
        `A message must hold exactly one of ${AGENT_MESSAGE_KEYS.join(", ")}; found ${keys.join(", ") || "none"}.`,
      );
    }
    const key = known[0]!;
    const body = value[key];
    const bodyPath = `${path}/${key}`;
    if (key === "callRendererFunction" || key === "agentFunctionResponse") {
      return this.fail(
        bodyPath,
        key === "callRendererFunction"
          ? "No basic catalog function may be called by the agent."
          : "This renderer never sends callAgentFunction, so there is nothing to respond to.",
        "INVALID_FUNCTION_CALL",
      );
    }
    if (!isA2uiRecord(body))
      return this.fail(bodyPath, `Expected an object, got ${describe(body)}.`);
    this.surfaceId = typeof body.surfaceId === "string" ? body.surfaceId : undefined;
    if (
      typeof body.surfaceId !== "string" ||
      body.surfaceId.trim() === "" ||
      body.surfaceId.length > 128
    ) {
      this.fail(
        `${bodyPath}/surfaceId`,
        '"surfaceId" must be a non-empty string of at most 128 characters.',
      );
    }
    switch (key) {
      case "createSurface":
        return this.createSurface(body, bodyPath);
      case "updateComponents":
        this.allowedKeys(body, bodyPath, ["surfaceId", "components"]);
        return this.components(body.components, `${bodyPath}/components`);
      case "updateDataModel":
        this.allowedKeys(body, bodyPath, ["surfaceId", "path", "value"]);
        if (
          body.path !== undefined &&
          (typeof body.path !== "string" || parseJsonPointer(body.path) === undefined)
        ) {
          this.fail(`${bodyPath}/path`, '"path" must be a JSON Pointer such as "/user/name".');
        }
        if (!("value" in body)) {
          this.fail(bodyPath, '"value" is required; set it to null to delete the key.');
        } else if (
          (body.path === undefined || body.path === "/" || body.path === "") &&
          !isA2uiRecord(body.value)
        ) {
          this.fail(`${bodyPath}/value`, "Replacing the whole data model needs an object.");
        }
        return;
      case "deleteSurface":
        return this.allowedKeys(body, bodyPath, ["surfaceId"]);
    }
  }

  private createSurface(body: Record<string, unknown>, path: string) {
    this.allowedKeys(body, path, [
      "surfaceId",
      "catalogId",
      "sendDataModel",
      "components",
      "dataModel",
      "metadata",
    ]);
    if (body.catalogId !== undefined) {
      if (typeof body.catalogId !== "string" || !this.options.allowCatalogId(body.catalogId)) {
        this.fail(
          `${path}/catalogId`,
          `Only the basic catalog is supported: "catalogId" must be "${A2UI_BASIC_CATALOG_ID}".`,
        );
      }
    }
    if (body.sendDataModel !== undefined && typeof body.sendDataModel !== "boolean") {
      this.fail(`${path}/sendDataModel`, '"sendDataModel" must be a boolean.');
    }
    if (body.dataModel !== undefined && !isA2uiRecord(body.dataModel)) {
      this.fail(`${path}/dataModel`, '"dataModel" must be an object.');
    }
    if (body.metadata !== undefined) {
      this.metadata(body.metadata, `${path}/metadata`);
    }
    if (body.components !== undefined) this.components(body.components, `${path}/components`);
  }

  private allowedKeys(
    value: Record<string, unknown>,
    path: string,
    allowed: ReadonlyArray<string>,
  ) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        this.fail(
          `${path}/${key}`,
          key === "theme"
            ? '"theme" was removed in v1.0; T3 Code applies its own theme.'
            : `Unknown property "${key}". Allowed: ${allowed.join(", ")}.`,
        );
      }
    }
  }

  private components(value: unknown, path: string) {
    if (!Array.isArray(value) || value.length === 0) {
      return this.fail(path, "Expected a non-empty array of components.");
    }
    const seen = new Set<string>();
    value.forEach((component, index) => {
      const componentPath = `${path}/${index}`;
      this.component(component, componentPath);
      if (isA2uiRecord(component) && typeof component.id === "string") {
        if (seen.has(component.id)) {
          this.fail(
            `${componentPath}/id`,
            `Duplicate component id "${component.id}" in one message.`,
          );
        }
        seen.add(component.id);
      }
    });
  }

  private component(value: unknown, path: string) {
    if (!isA2uiRecord(value))
      return this.fail(path, `Expected a component object, got ${describe(value)}.`);
    if (typeof value.id !== "string" || !isA2uiIdentifier(value.id)) {
      this.fail(
        `${path}/id`,
        '"id" must be an identifier (letters, digits, underscores; not starting with a digit), e.g. "submit_button".',
      );
    }
    if (value.component === "Surface") {
      return this.fail(
        `${path}/component`,
        '"Surface" is created by createSurface and cannot be sent.',
      );
    }
    const spec =
      typeof value.component === "string" && Object.hasOwn(COMPONENTS, value.component)
        ? COMPONENTS[value.component]
        : undefined;
    if (spec === undefined) {
      return this.fail(
        `${path}/component`,
        `Unknown component ${JSON.stringify(value.component)}. Use one of: ${Object.keys(COMPONENTS).join(", ")}.`,
      );
    }
    if (value["@catalogId"] !== undefined) {
      if (
        typeof value["@catalogId"] !== "string" ||
        !this.options.allowCatalogId(value["@catalogId"])
      ) {
        this.fail(
          `${path}/@catalogId`,
          `Only the basic catalog "${A2UI_BASIC_CATALOG_ID}" is supported.`,
        );
      }
    }
    if (value["@accessibility"] !== undefined)
      this.accessibility(value["@accessibility"], `${path}/@accessibility`);
    if (value["@metadata"] !== undefined) this.metadata(value["@metadata"], `${path}/@metadata`);
    for (const [key, entry] of Object.entries(value)) {
      if (COMMON_PROPS.has(key)) continue;
      const entryPath = `${path}/${key}`;
      if (key === "@checks") {
        if (spec.checkable !== true) {
          this.fail(entryPath, `${value.component} does not support "@checks".`);
        } else {
          this.checks(entry, entryPath);
        }
        continue;
      }
      const kind = spec.props[key];
      if (kind === undefined) {
        this.fail(
          entryPath,
          `${value.component} has no property "${key}". Allowed: ${Object.keys(spec.props).join(", ")}.`,
        );
        continue;
      }
      this.value(entry, kind, entryPath);
    }
    for (const key of spec.required) {
      if (value[key] === undefined) this.fail(path, `${value.component} requires "${key}".`);
    }
  }

  private metadata(value: unknown, path: string) {
    if (!isA2uiRecord(value)) return this.fail(path, "Metadata must be an object.");
    this.allowedKeys(value, path, ["extensions"]);
    if (value.extensions === undefined) return;
    if (!isA2uiRecord(value.extensions))
      return this.fail(`${path}/extensions`, '"extensions" must be an object.');
    for (const key of Object.keys(value.extensions)) {
      if (!isA2uiIdentifier(key)) {
        this.fail(
          `${path}/extensions/${key}`,
          `Extension names must be identifiers, such as com_example_audit.`,
        );
      }
    }
  }

  private accessibility(value: unknown, path: string) {
    if (!isA2uiRecord(value)) return this.fail(path, '"@accessibility" must be an object.');
    for (const [key, entry] of Object.entries(value)) {
      const entryPath = `${path}/${key}`;
      if (key === "label" || key === "description") this.value(entry, "DynamicString", entryPath);
      else if (key === "hidden") this.value(entry, "DynamicBoolean", entryPath);
      else if (key === "live")
        this.value(entry, { enum: ["off", "polite", "assertive"] }, entryPath);
      else this.fail(entryPath, `Unknown accessibility property "${key}".`);
    }
  }

  private checks(value: unknown, path: string) {
    if (!Array.isArray(value)) return this.fail(path, '"@checks" must be an array of check rules.');
    value.forEach((check, index) => {
      const checkPath = `${path}/${index}`;
      if (!isA2uiRecord(check)) return this.fail(checkPath, "A check rule must be an object.");
      this.allowedKeys(check, checkPath, ["condition", "message"]);
      if (check.message !== undefined && typeof check.message !== "string") {
        this.fail(`${checkPath}/message`, '"message" must be a string.');
      }
      if (
        isA2uiRecord(check.condition) &&
        ("@path" in check.condition || "@call" in check.condition)
      ) {
        this.dynamicObject(check.condition, `${checkPath}/condition`, false);
      } else {
        this.fail(
          `${checkPath}/condition`,
          '"condition" must be a {"@path"} binding or a {"@call"} function call.',
        );
      }
    });
  }

  private value(value: unknown, kind: Kind, path: string, userActivated = false, depth = 0) {
    if (typeof kind === "object") {
      if (typeof value !== "string" || !kind.enum.includes(value)) {
        this.fail(path, `Expected one of ${kind.enum.map((entry) => `"${entry}"`).join(", ")}.`);
      }
      return;
    }
    const literal = (predicate: (entry: unknown) => boolean, expected: string) => {
      if (isA2uiRecord(value) && ("@path" in value || "@call" in value)) {
        return this.dynamicObject(value, path, userActivated, depth);
      }
      if (!predicate(value)) {
        this.fail(
          path,
          `Expected ${expected} or a {"@path"}/{"@call"} binding, got ${describe(value)}.`,
        );
      }
    };
    switch (kind) {
      case "DynamicString":
        return literal((entry) => typeof entry === "string", "a string");
      case "DynamicNumber":
        return literal((entry) => typeof entry === "number" && Number.isFinite(entry), "a number");
      case "DynamicBoolean":
        return literal((entry) => typeof entry === "boolean", "a boolean");
      case "DynamicStringList":
        return literal(
          (entry) => Array.isArray(entry) && entry.every((item) => typeof item === "string"),
          "an array of strings",
        );
      case "DynamicValue":
      case "any":
        if (isA2uiRecord(value)) {
          if ("@path" in value || "@call" in value)
            return this.dynamicObject(value, path, userActivated, depth);
          const reserved = Object.keys(value).find((key) => RESERVED_KEY.test(key));
          if (reserved !== undefined) {
            this.fail(
              `${path}/${reserved}`,
              `Keys starting with a single "@" are reserved; write "@${reserved}" for a literal key.`,
            );
          }
        } else if (kind === "DynamicValue" && value === null) {
          this.fail(path, "Expected a value, got null.");
        }
        return;
      case "DynamicBooleanList":
        if (!Array.isArray(value) || value.length < 2) {
          return this.fail(path, "Expected an array of at least two booleans or bindings.");
        }
        value.forEach((entry, index) =>
          this.value(entry, "DynamicBoolean", `${path}/${index}`, userActivated, depth),
        );
        return;
      case "ComponentId":
        if (typeof value !== "string" || !isA2uiIdentifier(value)) {
          this.fail(path, "Expected a component id.");
        }
        return;
      case "ChildList":
        if (Array.isArray(value)) {
          value.forEach((entry, index) => this.value(entry, "ComponentId", `${path}/${index}`));
        } else if (isA2uiRecord(value)) {
          this.allowedKeys(value, path, ["componentId", "path"]);
          this.value(value.componentId, "ComponentId", `${path}/componentId`);
          if (typeof value.path !== "string") {
            this.fail(
              `${path}/path`,
              'A template needs a "path" string naming an array in the data model.',
            );
          }
        } else {
          this.fail(
            path,
            'Expected an array of component ids or a {"componentId", "path"} template.',
          );
        }
        return;
      case "Action":
        return this.action(value, path);
      case "Tabs":
        if (!Array.isArray(value) || value.length === 0)
          return this.fail(path, "Expected a non-empty array of tabs.");
        value.forEach((tab, index) => {
          const tabPath = `${path}/${index}`;
          if (!isA2uiRecord(tab)) return this.fail(tabPath, 'A tab must be {"title", "child"}.');
          this.allowedKeys(tab, tabPath, ["title", "child"]);
          this.value(tab.title, "DynamicString", `${tabPath}/title`);
          this.value(tab.child, "ComponentId", `${tabPath}/child`);
        });
        return;
      case "ChoiceOptions":
        if (!Array.isArray(value)) return this.fail(path, "Expected an array of options.");
        value.forEach((option, index) => {
          const optionPath = `${path}/${index}`;
          if (!isA2uiRecord(option))
            return this.fail(optionPath, 'An option must be {"label", "value"}.');
          this.allowedKeys(option, optionPath, ["label", "value"]);
          this.value(option.label, "DynamicString", `${optionPath}/label`);
          if (typeof option.value !== "string")
            this.fail(`${optionPath}/value`, "An option value must be a string.");
        });
        return;
      case "IconName":
        if (typeof value === "string") {
          if (!(BASIC_ICON_NAMES as ReadonlyArray<string>).includes(value)) {
            this.fail(path, `Unknown icon "${value}". Use one of: ${BASIC_ICON_NAMES.join(", ")}.`);
          }
        } else if (isA2uiRecord(value) && "svgPath" in value) {
          this.allowedKeys(value, path, ["svgPath"]);
          this.value(value.svgPath, "DynamicString", `${path}/svgPath`);
        } else if (isA2uiRecord(value) && "@path" in value) {
          this.dynamicObject(value, path, false);
        } else {
          this.fail(path, 'Expected an icon name, {"svgPath"} or a {"@path"} binding.');
        }
        return;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value))
          this.fail(path, "Expected a number.");
        return;
      case "integer":
        if (!Number.isInteger(value)) this.fail(path, "Expected an integer.");
        return;
      case "nonNegativeInteger":
        if (!Number.isInteger(value) || (value as number) < 0)
          this.fail(path, "Expected an integer of 0 or more.");
        return;
      case "positiveInteger":
        if (!Number.isInteger(value) || (value as number) < 1)
          this.fail(path, "Expected an integer of 1 or more.");
        return;
      case "Url":
        return literal(
          (entry) => typeof entry === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/.test(entry),
          "an absolute URL",
        );
      case "boolean":
        if (typeof value !== "boolean") this.fail(path, "Expected a boolean.");
        return;
      case "string":
        if (typeof value !== "string") this.fail(path, "Expected a string.");
        return;
    }
  }

  private action(value: unknown, path: string) {
    if (!isA2uiRecord(value))
      return this.fail(path, 'An action must be {"event"} or {"functionCall"}.');
    if ("event" in value) {
      this.allowedKeys(value, path, ["event"]);
      const event = value.event;
      const eventPath = `${path}/event`;
      if (!isA2uiRecord(event)) return this.fail(eventPath, '"event" must be an object.');
      this.allowedKeys(event, eventPath, ["name", "userMessage", "context"]);
      if (typeof event.name !== "string" || event.name.trim() === "") {
        this.fail(`${eventPath}/name`, 'The event needs a "name".');
      }
      if (event.userMessage !== undefined)
        this.value(event.userMessage, "DynamicString", `${eventPath}/userMessage`);
      if (event.context !== undefined) {
        if (!isA2uiRecord(event.context)) {
          this.fail(`${eventPath}/context`, '"context" must be an object of values or bindings.');
        } else {
          for (const [key, entry] of Object.entries(event.context)) {
            this.value(entry, "DynamicValue", `${eventPath}/context/${key}`, true);
          }
        }
      }
      return;
    }
    if ("functionCall" in value) {
      this.allowedKeys(value, path, ["functionCall"]);
      if (!isA2uiRecord(value.functionCall) || !("@call" in value.functionCall)) {
        return this.fail(
          `${path}/functionCall`,
          '"functionCall" must be a {"@call"} function call.',
        );
      }
      return this.dynamicObject(value.functionCall, `${path}/functionCall`, true);
    }
    this.fail(path, 'An action must be {"event": {...}} or {"functionCall": {...}}.');
  }

  /** A `{"@path"}` binding or `{"@call"}` function call. */
  private dynamicObject(
    value: Record<string, unknown>,
    path: string,
    userActivated: boolean,
    depth = 0,
  ) {
    if (depth > 16)
      return this.fail(path, "Function calls are nested too deeply.", "EXPRESSION_ERROR");
    if ("@path" in value) {
      this.allowedKeys(value, path, ["@path"]);
      if (typeof value["@path"] !== "string")
        this.fail(`${path}/@path`, '"@path" must be a JSON Pointer string.');
      return;
    }
    this.allowedKeys(value, path, ["@call", "args", "catalogId"]);
    const name = value["@call"];
    const spec =
      typeof name === "string" && Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
    if (spec === undefined) {
      return this.fail(
        `${path}/@call`,
        `Unknown function ${JSON.stringify(name)}. Use one of: ${Object.keys(FUNCTIONS).join(", ")}.`,
        "INVALID_FUNCTION_CALL",
      );
    }
    if (
      value.catalogId !== undefined &&
      (typeof value.catalogId !== "string" || !this.options.allowCatalogId(value.catalogId))
    ) {
      this.fail(
        `${path}/catalogId`,
        `Only the basic catalog "${A2UI_BASIC_CATALOG_ID}" is supported.`,
      );
    }
    if (spec.userActivation === true && !userActivated) {
      this.fail(
        `${path}/@call`,
        `${String(name)} runs only from a user action (a Button's action.functionCall), not in a binding or check.`,
        "EXPRESSION_ERROR",
      );
    }
    const args = value.args;
    if (args !== undefined && !isA2uiRecord(args))
      return this.fail(`${path}/args`, '"args" must be an object.');
    const argsPath = `${path}/args`;
    for (const key of spec.required) {
      if (args?.[key] === undefined)
        this.fail(
          argsPath,
          `${String(name)} requires the argument "${key}".`,
          "INVALID_FUNCTION_CALL",
        );
    }
    if (spec.anyOf !== undefined && !spec.anyOf.some((key) => args?.[key] !== undefined)) {
      this.fail(
        argsPath,
        `${String(name)} needs at least one of ${spec.anyOf.join(", ")}.`,
        "INVALID_FUNCTION_CALL",
      );
    }
    for (const [key, entry] of Object.entries(args ?? {})) {
      const kind = spec.args[key];
      const entryPath = `${argsPath}/${key}`;
      if (kind === undefined) {
        this.fail(entryPath, `${String(name)} has no argument "${key}".`, "INVALID_FUNCTION_CALL");
        continue;
      }
      if (isA2uiRecord(entry) && ("@path" in entry || "@call" in entry)) {
        if (
          kind === "string" ||
          kind === "integer" ||
          kind === "nonNegativeInteger" ||
          kind === "number"
        ) {
          this.fail(entryPath, `"${key}" must be a literal ${kind}.`, "INVALID_FUNCTION_CALL");
        } else {
          this.dynamicObject(entry, entryPath, userActivated, depth + 1);
        }
        continue;
      }
      this.value(entry, kind, entryPath, userActivated, depth + 1);
    }
    if (name === "regex" && typeof args?.pattern === "string") {
      try {
        compileA2uiRegex(args.pattern);
      } catch (error) {
        this.fail(
          `${argsPath}/pattern`,
          isA2uiRegexError(error) ? error.message : "Invalid pattern.",
          "EXPRESSION_ERROR",
        );
      }
    }
  }
}

export type A2uiValidationOutcome =
  | { readonly ok: true; readonly messages: ReadonlyArray<A2uiAgentMessage> }
  | { readonly ok: false; readonly errors: ReadonlyArray<A2uiError> };

/**
 * Validates agent→renderer messages against the v1.0 envelope and the basic catalog. Paths in
 * errors point into the submitted list, so a model can find and fix each one.
 */
export function validateA2uiMessages(
  value: unknown,
  options: { readonly allowCatalogId?: (catalogId: string) => boolean } = {},
): A2uiValidationOutcome {
  const messages = Array.isArray(value) ? value : [value];
  const validator = new Validator({
    allowCatalogId: options.allowCatalogId ?? ((catalogId) => catalogId === A2UI_BASIC_CATALOG_ID),
  });
  if (messages.length === 0) validator.fail("", "Send at least one message.");
  if (messages.length > A2UI_MAX_MESSAGES) {
    validator.fail("", `Send at most ${A2UI_MAX_MESSAGES} messages per call.`);
  }
  messages
    .slice(0, A2UI_MAX_MESSAGES)
    .forEach((message, index) => validator.message(message, `/${index}`));
  const surfaces = new Set(
    messages.flatMap((message) => {
      if (!isA2uiRecord(message)) return [];
      const body = Object.values(message).find(isA2uiRecord);
      return typeof body?.surfaceId === "string" ? [body.surfaceId] : [];
    }),
  );
  if (surfaces.size > A2UI_MAX_SURFACES_PER_CALL) {
    validator.fail("", `One call may touch at most ${A2UI_MAX_SURFACES_PER_CALL} surfaces.`);
  }
  return validator.errors.length > 0
    ? { ok: false, errors: validator.errors }
    : { ok: true, messages: messages as ReadonlyArray<A2uiAgentMessage> };
}

/** Third-party payloads arrive as a JSON array, one message, or JSONL text. */
export function parseA2uiPayload(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    try {
      return lines.map((line) => JSON.parse(line) as unknown);
    } catch {
      return undefined;
    }
  }
}
