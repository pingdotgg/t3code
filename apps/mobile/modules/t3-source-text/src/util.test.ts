import { expect, it, vi } from "vite-plus/test";

import { flattenStyles } from "./util";

vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  StyleSheet: {
    flatten: (styles: ReadonlyArray<object | undefined>) => Object.assign({}, ...styles),
  },
}));

it("resolves logical textAlign from explicit direction", () => {
  expect(flattenStyles({ textAlign: "start" }, undefined, true).textAlign).toBe("right");
  expect(flattenStyles({ textAlign: "end" }, undefined, true).textAlign).toBe("left");
  expect(flattenStyles({ textAlign: "start" }, undefined, false).textAlign).toBe("left");
});
