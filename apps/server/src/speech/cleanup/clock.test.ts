import { expect, it } from "vite-plus/test";

import { formatClockText } from "./clock.ts";
import { ProtectedTerms } from "./safety.ts";

const format = (text: string) => formatClockText(text, new ProtectedTerms());

it("formats a dotted clock after meet at when more words follow", () => {
  expect(format("meet at 2.30")).toBe("meet at 2:30");
  expect(format("let's meet at 2.30 tomorrow")).toBe("let's meet at 2:30 tomorrow");
});

it("keeps amounts and ranges after meet at", () => {
  expect(format("meet at 2.30 GB")).toBe("meet at 2.30 GB");
  expect(format("meet at 3.10 to 3.11 later")).toBe("meet at 3.10 to 3.11 later");
});
