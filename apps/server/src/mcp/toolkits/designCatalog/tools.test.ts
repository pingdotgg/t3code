import { expect, it } from "@effect/vitest";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { DesignCatalogToolkit } from "./tools.ts";

const tools = Object.values(DesignCatalogToolkit.tools);

it("exports strict top-level object schemas with every property described", () => {
  expect(tools).toHaveLength(7);
  for (const tool of tools) {
    const schema = advertisedJsonSchema(tool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, { readonly description?: unknown }>>;
      readonly anyOf?: unknown;
      readonly oneOf?: unknown;
      readonly additionalProperties?: unknown;
    };
    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf, `${tool.name} must not export a root anyOf`).toBeUndefined();
    expect(schema.oneOf, `${tool.name} must not export a root oneOf`).toBeUndefined();
    expect(schema.additionalProperties, `${tool.name} must reject unknown keys`).toBe(false);
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      expect(typeof property.description, `${tool.name}.${name} needs a description`).toBe(
        "string",
      );
    }
  }
});

it("keeps every description within the house budget", () => {
  for (const tool of tools) {
    const description = Tool.getDescription(tool) ?? "";
    expect(description.length, tool.name).toBeGreaterThan(40);
    expect(description.length, tool.name).toBeLessThanOrEqual(1_500);
  }
});

it("names, titles and annotates every tool (REVIEW-09 snapshot)", () => {
  const definitions = tools.map((tool) => {
    expect(tool.name).toMatch(/^designcatalog_[a-z]+_[a-z]+$/);
    return {
      name: tool.name,
      title: Context.getOrUndefined(tool.annotations, Tool.Title),
      readOnly: Context.get(tool.annotations, Tool.Readonly),
      destructive: Context.get(tool.annotations, Tool.Destructive),
      idempotent: Context.get(tool.annotations, Tool.Idempotent),
      openWorld: Context.get(tool.annotations, Tool.OpenWorld),
      descriptionSha256: bytesToHex(
        sha256(new TextEncoder().encode(Tool.getDescription(tool) ?? "")),
      ),
    };
  });
  expect(definitions).toMatchInlineSnapshot(`
    [
      {
        "descriptionSha256": "1c4926e437483ba4179d8703abf2fa21041a83b7cf1a50db09a29c1812eedc1d",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_find_patterns",
        "openWorld": true,
        "readOnly": true,
        "title": "Find UI patterns for a task",
      },
      {
        "descriptionSha256": "0a2e3a16dde8db14f54fee1a5bfdcab5a495aa76d3d1bd7f2c7ea7ab4ff91ea5",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_search_interactions",
        "openWorld": true,
        "readOnly": true,
        "title": "Search recorded interactions",
      },
      {
        "descriptionSha256": "a1326e9517bb5553216f259a189adee0938c78547b0d08692d2d3e95031b2a46",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_get_guide",
        "openWorld": true,
        "readOnly": true,
        "title": "Get an interaction or app guide",
      },
      {
        "descriptionSha256": "335b17f6ec678dfe83a7968fa8d1a7de2ca7179654aa8a8d2d5b5c95dc73cafa",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_get_media",
        "openWorld": true,
        "readOnly": true,
        "title": "Get recording and screenshot links",
      },
      {
        "descriptionSha256": "117d20e86ae89cd940464d1c4a458062d62a160a8b094681e9a592f8125869c3",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_list_apps",
        "openWorld": true,
        "readOnly": true,
        "title": "List apps in the catalog",
      },
      {
        "descriptionSha256": "191224a13fced0dc996785a4d151f914d9951918c393ee4df86e630f1ca5e8c1",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_list_tags",
        "openWorld": true,
        "readOnly": true,
        "title": "List tags or categories",
      },
      {
        "descriptionSha256": "13cbe0761312629232316969072735797810135a5594e9c43f0e4c3483f808a0",
        "destructive": false,
        "idempotent": true,
        "name": "designcatalog_refresh_catalog",
        "openWorld": true,
        "readOnly": false,
        "title": "Refresh the design catalog",
      },
    ]
  `);
});
