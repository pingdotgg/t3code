import type { RsbuildPlugin } from "@rsbuild/core";
import { transform } from "oxc-transform-react";

const NON_SOURCE_QUERY = /[?&](?:url|raw|inline|worker)(?:&|=|$)/;
const REACT_COMPILER_CODE_FILTER = /forwardRef|memo|\b(?:[A-Z]|use[A-Z0-9])/;

// The compiler Vitest's `react({ compiler: true })` runs. JSX is preserved so plugin-react's SWC
// pass still owns JSX and Fast Refresh.
export function pluginReactCompiler(): RsbuildPlugin {
  return {
    name: "t3code:react-compiler",
    setup(api) {
      api.transform(
        {
          test: /\.[cm]?[jt]sx?$/,
          resourceQuery: { not: NON_SOURCE_QUERY },
          codeFilter: REACT_COMPILER_CODE_FILTER,
        },
        async ({ code, resourcePath, environment }) => {
          if (/[/\\]node_modules[/\\]/.test(resourcePath)) return code;
          const result = await transform(resourcePath, code, {
            jsx: "preserve",
            reactCompiler: true,
            sourcemap: environment.config.output.sourceMap !== false,
          });
          if (result.fatal) {
            throw new Error(result.errors.map((error) => error.message).join("\n\n"));
          }
          return result.map ? { code: result.code, map: JSON.stringify(result.map) } : result.code;
        },
      );
    },
  };
}
