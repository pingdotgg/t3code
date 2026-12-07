import {
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  integerSettingField,
  type IntegerSettingField,
  commitIntegerSettingField,
  editIntegerSettingField,
  syncIntegerSettingField,
} from "./SettingsPanels.logic";

describe("auto-settle days field", () => {
  const AUTO_SETTLE_DAYS = {
    min: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    max: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  };
  const type = (field: IntegerSettingField, ...drafts: string[]) =>
    drafts.reduce(editIntegerSettingField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(integerSettingField(14, AUTO_SETTLE_DAYS), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitIntegerSettingField(typed);
    expect(committed.submit).toBe(30);
    expect(commitIntegerSettingField(committed.field).submit).toBeNull();

    const confirmed = syncIntegerSettingField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitIntegerSettingField(
      type(integerSettingField(14, AUTO_SETTLE_DAYS), draft),
    );
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
