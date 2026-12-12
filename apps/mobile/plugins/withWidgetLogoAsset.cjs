"use strict";

// Precede expo-widgets so its reverse-ordered mods create and wipe the target before assets are added.

const path = require("path");
const fs = require("fs");
const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");
const { addWidgetAssetCatalog } = require("./lib/addWidgetAssetCatalog.cjs");

const TARGET_NAME = "ExpoWidgetsTarget";
const CATALOG_NAME = "Assets.xcassets";
const IMAGE_SET = "T3Mark.imageset";
const SVG_NAME = "T3Mark.svg";
// The full-color crown and "S3", for surfaces that show the brand in color.
const LOGO_SET = "S3Logo.imageset";
const LOGO_SCALES = [
  { scale: "1x", file: "s3-crown.png" },
  { scale: "2x", file: "s3-crown@2x.png" },
  { scale: "3x", file: "s3-crown@3x.png" },
];

const CATALOG_CONTENTS = JSON.stringify({ info: { author: "expo", version: 1 } }, null, 2) + "\n";
const IMAGE_SET_CONTENTS =
  JSON.stringify(
    {
      images: [{ idiom: "universal", filename: SVG_NAME }],
      info: { author: "expo", version: 1 },
      properties: {
        "preserves-vector-representation": true,
        "template-rendering-intent": "template",
      },
    },
    null,
    2,
  ) + "\n";

const LOGO_SET_CONTENTS =
  JSON.stringify(
    {
      images: LOGO_SCALES.map(({ scale, file }) => ({ idiom: "universal", scale, filename: file })),
      info: { author: "expo", version: 1 },
      properties: { "template-rendering-intent": "original" },
    },
    null,
    2,
  ) + "\n";

function withAssetFiles(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const source = path.join(cfg.modRequest.projectRoot, "assets", "widget", SVG_NAME);
      const catalogDir = path.join(cfg.modRequest.platformProjectRoot, TARGET_NAME, CATALOG_NAME);
      const imageSetDir = path.join(catalogDir, IMAGE_SET);
      fs.mkdirSync(imageSetDir, { recursive: true });
      fs.writeFileSync(path.join(catalogDir, "Contents.json"), CATALOG_CONTENTS);
      fs.writeFileSync(path.join(imageSetDir, "Contents.json"), IMAGE_SET_CONTENTS);
      fs.copyFileSync(source, path.join(imageSetDir, SVG_NAME));
      const logoDir = path.join(catalogDir, LOGO_SET);
      fs.mkdirSync(logoDir, { recursive: true });
      fs.writeFileSync(path.join(logoDir, "Contents.json"), LOGO_SET_CONTENTS);
      for (const { file } of LOGO_SCALES) {
        fs.copyFileSync(
          path.join(cfg.modRequest.projectRoot, "assets", "brand", file),
          path.join(logoDir, file),
        );
      }
      return cfg;
    },
  ]);
}

function withAssetWiring(config) {
  return withXcodeProject(config, (cfg) => {
    addWidgetAssetCatalog(cfg.modResults, { targetName: TARGET_NAME });
    return cfg;
  });
}

module.exports = function withWidgetLogoAsset(config) {
  return withAssetWiring(withAssetFiles(config));
};
