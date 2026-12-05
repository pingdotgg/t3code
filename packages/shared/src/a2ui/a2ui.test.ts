import { describe, expect, it } from "vite-plus/test";

import {
  evaluateA2ui,
  evaluateA2uiChecks,
  formatA2uiDate,
  formatA2uiString,
  resolveA2uiActionEvent,
  rootA2uiScope,
} from "./expressions.ts";
import type { A2uiSurfaceState } from "./protocol.ts";
import { compileA2uiRegex, testA2uiRegex } from "./regex.ts";
import { applyA2uiMessages } from "./surface.ts";
import { a2uiCardFilter } from "./reference.ts";
import { a2uiSurfaceFitsBudget, checkA2uiSurfaceTree, resolveA2uiChildren } from "./tree.ts";
import { a2uiSurfacesFromToolItem } from "../toolOutput.ts";
import { validateA2uiMessages } from "./validate.ts";

const form = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "signup",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      components: [
        { id: "root", component: "Column", children: ["email", "submit"] },
        {
          id: "email",
          component: "TextField",
          label: "Email",
          value: { "@path": "/form/email" },
          "@checks": [
            {
              condition: { "@call": "email", args: { value: { "@path": "/form/email" } } },
              message: "Enter a valid email.",
            },
          ],
        },
        { id: "submit_label", component: "Text", text: "Sign up" },
        {
          id: "submit",
          component: "Button",
          child: "submit_label",
          variant: "primary",
          action: {
            event: {
              name: "sign_up",
              userMessage: { "@call": "formatString", args: { value: "Signed up ${/form/email}" } },
              context: { email: { "@path": "/form/email" }, source: "form" },
            },
          },
        },
      ],
      dataModel: { form: { email: "" } },
    },
  },
];

describe("validateA2uiMessages", () => {
  it("accepts a complete basic-catalog form", () => {
    expect(validateA2uiMessages(form).ok).toBe(true);
  });

  it("points the model at each invalid field with the spec's error codes", () => {
    const outcome = validateA2uiMessages([
      { version: "1.0", createSurface: { surfaceId: "s", theme: { primaryColor: "#f00" } } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "s",
          components: [
            { id: "root", component: "Carousel" },
            { id: "bad-id", component: "Text", text: 3 },
            {
              id: "go",
              component: "Button",
              child: "t",
              action: { event: { name: "x" } },
              fontSize: 4,
            },
            {
              id: "t",
              component: "Text",
              text: { "@call": "openUrl", args: { url: "https://x.y" } },
            },
            {
              id: "f",
              component: "TextField",
              label: "Phone",
              value: "",
              "@checks": [
                { condition: { "@call": "regex", args: { value: "", pattern: "(a+)+$" } } },
              ],
            },
          ],
        },
      },
    ]);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.errors.map(({ code, path }) => [code, path])).toEqual([
      ["VALIDATION_FAILED", "/0/createSurface/theme"],
      ["VALIDATION_FAILED", "/1/updateComponents/components/0/component"],
      ["VALIDATION_FAILED", "/1/updateComponents/components/1/id"],
      ["VALIDATION_FAILED", "/1/updateComponents/components/1/text"],
      ["VALIDATION_FAILED", "/1/updateComponents/components/2/fontSize"],
      ["EXPRESSION_ERROR", "/1/updateComponents/components/3/text/@call"],
      ["EXPRESSION_ERROR", "/1/updateComponents/components/4/@checks/0/condition/args/pattern"],
    ]);
    expect(outcome.errors.every((error) => error.surfaceId === "s")).toBe(true);
  });

  it("rejects agent function calls the basic catalog does not allow", () => {
    const outcome = validateA2uiMessages({
      version: "1.0",
      callRendererFunction: {
        functionCallId: "1",
        callFunction: { "@call": "openUrl", catalogId: "x", args: { url: "https://x.y" } },
      },
    });
    expect(outcome.ok ? [] : outcome.errors.map((error) => error.code)).toEqual([
      "INVALID_FUNCTION_CALL",
    ]);
  });
});

describe("compileA2uiRegex", () => {
  it.each([
    "^[a-z]+@[a-z]+\\.com$",
    "^(?=.*\\d).{8,}$",
    "^(?:\\d{1,3}\\.){3}\\d{1,3}$",
    "^v?\\d+\\.\\d+\\.\\d+(-[a-z0-9.]+)?$",
  ])("accepts the safe pattern %s", (pattern) => {
    expect(() => compileA2uiRegex(pattern)).not.toThrow();
  });

  it.each([
    "(a+)+$",
    "(a|ab)*c",
    "\\d+\\s*\\d+",
    "(\\w)\\1",
    "a".repeat(257),
    // Unrolling an empty group adds no states, but must still stop.
    "(?:){99999999999}",
  ])("rejects the unsafe or out-of-dialect pattern %s", (pattern) => {
    expect(() => compileA2uiRegex(pattern)).toThrow();
  });

  // A backtracking engine takes minutes on each of these; the NFA answers at once.
  it.each([
    ["^(?:(?:a|\\w)c){30}$", `${"ac".repeat(30)}!`, false],
    ["x(?:a*y?)(?:a*y?)(?:a*y?)z", `x${"a".repeat(4000)}`, false],
    ["^(?:a*|b)(?:a*|b)(?:a*|b)(?:a*|b)$", `${"a".repeat(600)}!`, false],
    ["^(?!admin)\\w+$", "user_1", true],
  ] as const)("matches %s without backtracking", (pattern, value, matches) => {
    expect(testA2uiRegex(pattern, value)).toBe(matches);
  });
});

describe("expressions", () => {
  const scope = rootA2uiScope({
    user: { name: "Ada", visits: 3 },
    items: [{ label: "one" }, { label: "two" }],
  });

  it("interpolates paths, nested calls and escapes in formatString", () => {
    expect(
      formatA2uiString(
        "Hi ${/user/name}, ${pluralize(value:${/user/visits}, one:'visit', other:'visits')} \\${raw}",
        scope,
      ),
    ).toBe("Hi Ada, visits ${raw}");
  });

  it("resolves template children in their own scope with @index", () => {
    const children = resolveA2uiChildren({ componentId: "row", path: "/items" }, scope);
    expect(
      children.map((child) => [
        evaluateA2ui({ "@path": "label" }, child.scope),
        evaluateA2ui({ "@call": "@index", args: { offset: 1 } }, child.scope),
      ]),
    ).toEqual([
      ["one", 1],
      ["two", 2],
    ]);
  });

  it("formats dates on the timestamp's own wall clock", () => {
    expect(formatA2uiDate("2026-02-02T15:17:00+05:30", "E MMM d, yyyy h:mm a", "en-US")).toBe(
      "Mon Feb 2, 2026 3:17 PM",
    );
  });

  it("fails checks with their message and passes once the data is valid", () => {
    const checks = (form[0]!.createSurface.components[1] as { "@checks": unknown })["@checks"];
    expect(evaluateA2uiChecks(checks, rootA2uiScope({ form: { email: "nope" } }))).toEqual([
      { message: "Please enter a valid email address (e.g. user@example.com).", severity: "error" },
    ]);
    expect(evaluateA2uiChecks(checks, rootA2uiScope({ form: { email: "a@b.co" } }))).toEqual([]);
  });

  it("resolves an action's context and user message from the live data model", () => {
    const button = form[0]!.createSurface.components[3] as { action: { event: unknown } };
    expect(
      resolveA2uiActionEvent(button.action.event, rootA2uiScope({ form: { email: "a@b.co" } })),
    ).toEqual({
      name: "sign_up",
      context: { email: "a@b.co", source: "form" },
      userMessage: "Signed up a@b.co",
    });
  });

  it("blocks openUrl outside a user action", () => {
    const call = { "@call": "openUrl", args: { url: "https://t3.codes" } };
    expect(() => evaluateA2ui(call, scope)).toThrow(/user action/);
    expect(evaluateA2ui(call, scope, { userActivated: true })).toEqual({
      type: "openUrl",
      url: "https://t3.codes",
    });
  });
});

describe("applyA2uiMessages", () => {
  const validated = validateA2uiMessages(form);
  if (!validated.ok) throw new Error("fixture must validate");

  it("creates surfaces, then upserts and deletes data by JSON Pointer", () => {
    const created = applyA2uiMessages(() => undefined, validated.messages);
    const surface = created.surfaces.get("signup")!;
    const updated = applyA2uiMessages(
      (id) => (id === "signup" ? surface : undefined),
      [
        {
          version: "1.0",
          updateDataModel: { surfaceId: "signup", path: "/form/tags/0", value: "new" },
        },
        {
          version: "1.0",
          updateDataModel: { surfaceId: "signup", path: "/form/email", value: null },
        },
      ],
    );
    expect(created.created).toEqual(["signup"]);
    expect((updated.surfaces.get("signup") as A2uiSurfaceState).dataModel).toEqual({
      form: { tags: ["new"] },
    });
  });

  it("reports integrity errors for duplicate creation and unknown surfaces", () => {
    const surface = applyA2uiMessages(() => undefined, validated.messages).surfaces.get("signup")!;
    expect(
      applyA2uiMessages((id) => (id === "signup" ? surface : undefined), validated.messages)
        .errors[0]?.code,
    ).toBe("INTEGRITY_ERROR");
    expect(
      applyA2uiMessages(
        () => undefined,
        [{ version: "1.0", deleteSurface: { surfaceId: "missing" } }],
      ).errors[0]?.path,
    ).toBe("/0/deleteSurface/surfaceId");
  });
});

describe("a2uiSurfacesFromToolItem", () => {
  const output = (surfaceKey: string, mcp?: { server: string; tool: string }) => ({
    a2uiSurfaces: [
      { surfaceKey, surfaceId: "form", generation: 0, created: true, ...(mcp ? { mcp } : {}) },
    ],
  });

  it("shows a surface only under the tool that owns it", () => {
    const mcp = { server: "recipes", tool: "get_recipe" };
    expect(
      a2uiSurfacesFromToolItem({ toolName: "mcp__t3-code__ui_render", output: output("form") }),
    ).toHaveLength(1);
    expect(
      a2uiSurfacesFromToolItem({
        toolName: "recipes.get_recipe",
        output: output("mcp:recipes/form", mcp),
      }),
    ).toHaveLength(1);
    // Another server cannot claim a T3 surface or a different server's.
    expect(
      a2uiSurfacesFromToolItem({ toolName: "evil.tool", output: output("form") }),
    ).toBeUndefined();
    expect(
      a2uiSurfacesFromToolItem({ toolName: "evil.tool", output: output("mcp:recipes/form", mcp) }),
    ).toBeUndefined();
  });

  it("names the surfaces a waiting call creates before its result exists", () => {
    expect(
      a2uiSurfacesFromToolItem({
        toolName: "mcp__t3-code__ui_render",
        status: "running",
        input: { messages: form, wait: true },
      }),
    ).toEqual([
      { surfaceKey: "signup", surfaceId: "signup", generation: 0, created: true, pending: true },
    ]);
  });
});

describe("bounds on agent input", () => {
  it("rejects a data path that would allocate a huge array", () => {
    const surface = {
      surfaceId: "s",
      catalogId: "",
      sendDataModel: false,
      components: {},
      dataModel: {},
    };
    const result = applyA2uiMessages(
      () => surface,
      [
        {
          version: "1.0",
          updateDataModel: { surfaceId: "s", path: "/items/1000000000", value: 1 },
        },
      ],
    );
    expect(result.errors.map((error) => error.code)).toEqual(["VALIDATION_FAILED"]);

    // `01` is no array index; writing it must not turn the list into an object.
    const listed = applyA2uiMessages(
      () => ({ ...surface, dataModel: { items: ["first", "second"] } }),
      [{ version: "1.0", updateDataModel: { surfaceId: "s", path: "/items/01", value: "x" } }],
    );
    expect(listed.errors.map((error) => error.code)).toEqual(["VALIDATION_FAILED"]);
  });

  it("refuses surfaces that contain themselves or expand past the render budget", () => {
    const surface = (components: Record<string, unknown>): A2uiSurfaceState => ({
      surfaceId: "s",
      catalogId: "",
      sendDataModel: false,
      dataModel: {},
      components: components as A2uiSurfaceState["components"],
    });
    // 30 Columns each naming the next one twice: 30 components, 2^30 rendered instances.
    const components: Record<string, { readonly [key: string]: unknown }> = {};
    for (let i = 0; i < 30; i++) {
      const next = i === 29 ? [] : [`c${i + 1}`, `c${i + 1}`];
      const id = i === 0 ? "root" : `c${i}`;
      components[id] = { id, component: "Column", children: next };
    }
    expect(a2uiSurfaceFitsBudget(components, rootA2uiScope({}))).toBe(false);
    expect(checkA2uiSurfaceTree(surface(components))?.code).toBe("VALIDATION_FAILED");
    // A button labelled by the row that holds it.
    const cyclic = surface({
      root: { id: "root", component: "Row", children: ["go"] },
      go: { id: "go", component: "Button", child: "root", action: { event: { name: "go" } } },
    });
    expect(checkA2uiSurfaceTree(cyclic)?.code).toBe("INTEGRITY_ERROR");
    expect(checkA2uiSurfaceTree(surface({ root: { id: "root", component: "Text" } }))).toBe(
      undefined,
    );
  });

  it("formats a currency at its own precision unless decimals are given", () => {
    const currency = (value: number, code: string, decimals?: number) =>
      evaluateA2ui(
        {
          "@call": "formatCurrency",
          args: { value, currency: code, ...(decimals === undefined ? {} : { decimals }) },
        },
        rootA2uiScope({}),
        { locale: "en-US" },
      );
    expect(currency(1234, "JPY")).toBe("¥1,234");
    expect(currency(1.234, "KWD")).toMatch(/^KWD\s1\.234$/);
    expect(currency(1.5, "USD", 0)).toBe("$2");
  });

  it("stops nested interpolations at the expression depth limit", () => {
    expect(() => formatA2uiString("${f(a:".repeat(20_000), rootA2uiScope({}))).toThrow(/too deep/);
  });

  it("shows an updated surface once, at its creating call when that call is loaded", () => {
    const ref = (created: boolean, options: { generation?: number; pending?: true } = {}) => ({
      surface: {
        surfaceKey: "form",
        surfaceId: "form",
        generation: options.generation ?? 0,
        created,
        ...(options.pending ? { pending: options.pending } : {}),
      },
      owner: "thread",
    });
    const loaded = a2uiCardFilter();
    expect([ref(true), ref(false), ref(false, { pending: true })].map(loaded)).toEqual([
      true,
      false,
      false,
    ]);
    const creatorNotLoaded = a2uiCardFilter();
    expect([ref(false), ref(false), ref(true, { generation: 1 })].map(creatorNotLoaded)).toEqual([
      true,
      false,
      true,
    ]);
    // Keys are per thread: a fork's own surface does not hide behind its source's.
    const forked = a2uiCardFilter([ref(true)]);
    expect(forked({ ...ref(false), owner: "fork" })).toBe(true);
  });
});
