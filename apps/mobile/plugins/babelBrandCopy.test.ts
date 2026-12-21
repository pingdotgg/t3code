import * as NodeModule from "node:module";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const babel = require("@babel/core") as {
  transformSync: (
    code: string,
    options: Record<string, unknown>,
  ) => { code?: string | null } | null;
};
const { precomputeMessages } = require("@generaltranslation/compiler/babel");
const babelBrandCopy = require("./babelBrandCopy.cjs");

const UPSTREAM = ["T3", "Code"].join(" ");
const SOURCE = `
import { useGT } from "gt-react-native";
export function Welcome() {
  const gt = useGT();
  return <Text label="${UPSTREAM}">{gt\`Welcome to \${{ product: "${UPSTREAM}" }}\`} ${UPSTREAM} \${gt\`Open ${UPSTREAM}\`}</Text>;
}
`;

function compile(plugins: unknown[], filename = "/repo/apps/mobile/src/Welcome.tsx") {
  return (
    babel.transformSync(SOURCE, {
      filename,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ["jsx", "typescript"] },
      plugins,
    })?.code ?? ""
  );
}

it("renames the product after GT hashes each message, leaving the hashes upstream's", () => {
  const hashes = (code: string) => code.match(/\$_hash: "[^"]+"/g);
  const upstream = compile([precomputeMessages]);
  const branded = compile([precomputeMessages, babelBrandCopy]);

  expect(upstream).toContain(UPSTREAM);
  expect(branded).not.toContain(UPSTREAM);
  expect(branded).toContain("The Hub");
  expect(hashes(upstream)?.length).toBeGreaterThan(0);
  expect(hashes(branded)).toEqual(hashes(upstream));
});

it("leaves dependencies and tests as written", () => {
  expect(compile([babelBrandCopy], "/repo/node_modules/x/index.js")).toContain(UPSTREAM);
  expect(compile([babelBrandCopy], "/repo/apps/mobile/src/Welcome.test.tsx")).toContain(UPSTREAM);
});
