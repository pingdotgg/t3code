import type { StudioPackCredit } from "@t3tools/contracts/studio";
import { describe, expect, it } from "vite-plus/test";

import { studioCreditRows } from "./studioCredits.logic";

const fluid: StudioPackCredit = {
  id: "fluidr3-gm",
  name: "Fluid R3 GM",
  version: "3.1",
  licence: "MIT",
  licenceUrl: "https://sources.debian.org/src/fluid-soundfont/3.1-6/COPYING/",
  attribution:
    "Fluid (R3) SoundFont. Copyright (c) 2000-2002, 2008 Frank Wen. Released under the MIT License.",
  sourceUrl: "https://sources.debian.org/src/fluid-soundfont/3.1-6/",
};

const generalUser: StudioPackCredit = {
  id: "generaluser-gs",
  name: "GeneralUser GS",
  version: "2.0.3",
  licence: "LicenseRef-GeneralUser-GS-2.0",
  licenceUrl: "https://github.com/mrbumpy409/GeneralUser-GS/blob/main/documentation/LICENSE.txt",
  attribution:
    "GeneralUser GS v2.0.3 by S. Christian Collins (https://www.schristiancollins.com/generaluser).",
  sourceUrl: "https://www.schristiancollins.com/generaluser",
};

describe("studioCreditRows", () => {
  it("credits each installed pack with its exact attribution, licence and source", () => {
    const { packs } = studioCreditRows([generalUser, fluid]);

    expect(packs).toEqual([
      {
        id: "fluidr3-gm",
        name: "Fluid R3 GM",
        version: "3.1",
        attribution: fluid.attribution,
        licence: "MIT",
        licenceUrl: fluid.licenceUrl,
        sourceUrl: fluid.sourceUrl,
        note: null,
      },
      {
        id: "generaluser-gs",
        name: "GeneralUser GS",
        version: "2.0.3",
        attribution: generalUser.attribution,
        licence: "LicenseRef-GeneralUser-GS-2.0",
        licenceUrl: generalUser.licenceUrl,
        sourceUrl: generalUser.sourceUrl,
        note: "sample-provenance",
      },
    ]);
  });

  it("credits every Craft app under its dual licence", () => {
    const { apps, packs } = studioCreditRows([]);

    expect(packs).toEqual([]);
    expect(apps.map((app) => [app.name, app.licence, app.sourceUrl])).toEqual([
      ["PhotoCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/photocraft"],
      ["VectorCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/vectorcraft"],
      ["FigCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/figcraft"],
      ["FilmCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/filmcraft"],
      ["SoundCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/soundcraft"],
      ["PdfCraft", "Apache-2.0 OR MIT", "https://github.com/storytold/pdfcraft"],
    ]);
  });
});
