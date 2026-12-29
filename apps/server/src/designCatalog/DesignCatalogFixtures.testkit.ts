import { buildCatalog, type DesignCatalogRawIndex } from "./DesignCatalogIndex.ts";

/** Invented index files in the shape of the repository's. Nothing here is upstream content. */
const media = (folder: string, withVideo = true) => [
  {
    file: `by-app/${folder}/image-0.png`,
    url: "",
    source_url: "https://cdn.example.test/poster.png",
  },
  ...(withVideo
    ? [
        {
          file: `by-app/${folder}/video.mp4`,
          url: "https://cdn.example.test/main.mp4",
          quality: { width: 1080, height: 1920, duration: "6.5" },
        },
      ]
    : []),
];

const shot = (
  id: string,
  code: string,
  app: string,
  title: string,
  category: string,
  groups: {
    Gestures?: Array<string>;
    Patterns?: Array<string>;
    Effects?: Array<string>;
    Elements?: Array<string>;
  },
  short: string,
  long: string,
) => ({
  section: "shots",
  id,
  title,
  app,
  Category: category,
  Interaction: Object.values(groups).flat(),
  interaction_groups: {
    Product: [],
    Gestures: [],
    Patterns: [],
    Effects: [],
    Elements: [],
    ...groups,
  },
  reference_code: code,
  fields: { "Short Description": short, "Long Description": long },
  media: media(`${app}/shots/${id}-${title.toLowerCase().replaceAll(" ", "-")}`),
});

export const rawIndex: DesignCatalogRawIndex = {
  shots: [
    shot(
      "0393",
      "1000000001",
      "Orbit",
      "Orbit Plan Sheet Expand",
      "Finance",
      {
        Gestures: ["Drag", "Tap"],
        Patterns: ["Bottom Sheet", "Paywall"],
        Effects: ["Spring Physics"],
        Elements: ["Card"],
      },
      "A plan sheet expands from the bar into a full screen modal.",
      "Dragging the handle lifts the sheet; releasing past the midpoint expands it to a modal while the page behind dims.",
    ),
    shot(
      "0394",
      "1000000002",
      "Orbit",
      "Orbit Plan Sheet Dismiss",
      "Finance",
      { Gestures: ["Drag"], Patterns: ["Bottom Sheet"], Effects: ["Fade"], Elements: ["Card"] },
      "Dragging the plan sheet down dismisses it with a fade.",
      "The sheet follows the finger, then fades out when released below a threshold.",
    ),
    shot(
      "0500",
      "1000000003",
      "Pebble",
      "Pebble Intro Carousel",
      "Lifestyle",
      {
        Gestures: ["Swipe"],
        Patterns: ["Carousel", "Onboarding"],
        Effects: ["Spring Physics", "Stagger"],
        Elements: ["Avatar"],
      },
      "Swiping intro cards settle with a spring.",
      "Each card snaps to center on release; the dots update in step with the active card.",
    ),
    shot(
      "0501",
      "1000000004",
      "Mango",
      "Mango Pull To Refresh",
      "Food & Drink",
      {
        Gestures: ["Pull"],
        Patterns: ["Pull to Refresh"],
        Effects: ["Bounce"],
        Elements: ["Spinner"],
      },
      "Pulling the feed down shows a bouncing spinner.",
      "The spinner stretches with the pull and bounces once the refresh commits.",
    ),
    { section: "shots", id: "bad", title: "No code", app: "Nobody" },
  ],
  appsites: [
    {
      section: "appsites",
      id: "097",
      title: "Pebble Landing Page Flip",
      app: "Pebble",
      reference_code: "2000000001",
      Interaction: [],
      interaction_groups: {},
      fields: {
        "Short Description": "A landing page flips between sections.",
        "Long Description": "Scrolling flips a 3D page.",
      },
      media: media("Pebble/appsites/097-flip"),
    },
  ],
  motion: [
    {
      section: "motion",
      id: "196",
      title: "Circuit Brand Reel",
      app: "Circuit",
      reference_code: "3000000001",
      Interaction: [],
      motion_tags: ["3D", "Identity"],
      fields: { "Short Description": "A brand reel with a pill badge." },
      media: media("Circuit/motion/196-reel", false),
    },
  ],
  apps: [
    {
      section: "apps",
      id: "a1",
      title: "Orbit",
      app: "Orbit",
      Category: "Finance",
      reference_code: "4000000001",
      fields: { Intro: "Orbit is a budgeting app with sheet based flows." },
      media: [],
    },
    {
      section: "apps",
      id: "a2",
      title: "Pebble",
      app: "Pebble",
      Category: "Lifestyle",
      reference_code: "4000000002",
      fields: { Intro: "Pebble is a habit tracker." },
      media: [],
    },
  ],
  guides: {
    entries: { "1000000001": "guides/references/1000000001/DESIGN.md" },
    apps: {
      Orbit: "guides/apps/orbit-aaaa1111/DESIGN.md",
      Pebble: "guides/apps/pebble-bbbb2222/DESIGN.md",
      "Air India": "guides/apps/air-india-cccc3333/DESIGN.md",
    },
  },
};

export const fixtureCatalog = (revision = "a".repeat(40), fetchedAt = 1_700_000_000_000) =>
  buildCatalog(rawIndex, { revision, fetchedAt });

/** A guide shaped like the repository's: nav line, thumbnails, relative links, entities. */
export const guideMarkdown = (
  code: string,
) => `[Open UI](../../../README.md) · [Orbit](../../apps/orbit-aaaa1111/DESIGN.md)

# Shots ${code} · Orbit Plan Sheet Expand

[<img src="../../../library/by-app/Orbit/shots/0393/image-0.png" width="260" alt="Reference">](../../../library/by-app/Orbit/shots/0393/video.mp4)

[Play recording](../../../library/by-app/Orbit/shots/0393/video.mp4) · 1080 × 1920 · 6.50 s

## Behavior

Dragging the handle lifts the sheet. It&#x27;s released &amp; settles.

## Video observations

Time | Mean brightness
---|---:
0 s | 34

## Interaction anatomy

- **Gestures** · Drag, Tap

## Implementation checks

- Keep the sheet anchored to the bottom edge while it settles.
- Offer a button that dismisses it.
- Test reduced motion.

## Image references

[<img src="../../../library/by-app/Orbit/shots/0393/image-0.png" width="100">](../../../library/by-app/Orbit/shots/0393/image-0.png) Poster
`;
