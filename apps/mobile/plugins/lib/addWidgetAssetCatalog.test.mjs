import { describe, expect, it, vi } from "vite-plus/test";

import widgetAssets from "./addWidgetAssetCatalog.cjs";

const { addWidgetAssetCatalog } = widgetAssets;
const targetName = "ExpoWidgetsTarget";
const phaseName = '"Compile Widget Assets"';

function projectWithWidgetTarget(oldScript) {
  const buildPhases = oldScript === undefined ? [] : [{ value: "widgetAssets" }];
  const phases =
    oldScript === undefined
      ? {}
      : { widgetAssets: { name: phaseName, shellScript: oldScript, alwaysOutOfDate: 1 } };
  const project = {
    hash: {
      project: {
        objects: {
          PBXNativeTarget: { widget: { name: targetName, buildPhases } },
          PBXShellScriptBuildPhase: phases,
        },
      },
    },
    addBuildPhase: vi.fn(() => {
      buildPhases.push({ value: "widgetAssets" });
      phases.widgetAssets = { name: phaseName };
      return { uuid: "widgetAssets" };
    }),
  };
  return { project, phases, buildPhases };
}

describe("addWidgetAssetCatalog", () => {
  it("creates one phase that copies the Turkish widget strings and is unchanged on rerun", () => {
    const { project, phases, buildPhases } = projectWithWidgetTarget();
    expect(addWidgetAssetCatalog(project, { targetName })).toBe(true);
    expect(addWidgetAssetCatalog(project, { targetName })).toBe(false);
    expect(project.addBuildPhase).toHaveBeenCalledOnce();
    expect(buildPhases).toEqual([{ value: "widgetAssets" }]);
    expect(JSON.parse(phases.widgetAssets.shellScript)).toContain(
      'cp "${SRCROOT}/../locales/widgets/tr.lproj/Localizable.strings" "$DEST/tr.lproj/Localizable.strings"',
    );
  });

  it("upgrades an older generated phase in place without adding another", () => {
    const { project, phases, buildPhases } = projectWithWidgetTarget('"xcrun actool"');
    const previous = phases.widgetAssets;
    const fresh = projectWithWidgetTarget();
    addWidgetAssetCatalog(fresh.project, { targetName });
    expect(addWidgetAssetCatalog(project, { targetName })).toBe(true);
    expect(phases.widgetAssets).toBe(previous);
    expect(previous.shellScript).toBe(fresh.phases.widgetAssets.shellScript);
    expect(previous.alwaysOutOfDate).toBe(1);
    expect(addWidgetAssetCatalog(project, { targetName })).toBe(false);
    expect(project.addBuildPhase).not.toHaveBeenCalled();
    expect(buildPhases).toEqual([{ value: "widgetAssets" }]);
  });
});
