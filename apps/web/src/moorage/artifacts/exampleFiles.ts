import coast from "./files/guide/coast.svg?raw";
import guideScript from "./files/guide/guide.js?raw";
import index from "./files/guide/index.html?raw";
import plan from "./files/guide/plan.html?raw";
import share from "./files/guide/share.html?raw";
import style from "./files/guide/style.css?raw";
import exampleTrip from "./files/example-trip.json?raw";
import howSharingWorks from "./files/how-sharing-works.md?raw";
import photoPath from "./files/photo-path.html?raw";
import shareIdeas from "./files/share-ideas.html?raw";
import sharedTrips from "./files/shared-trips-per-week.csv?raw";
import endedLink from "./files/ended-link.png?url&no-inline";
import mapJumpsBack from "./files/map-jumps-back.webp?url&no-inline";
import mapLicence from "./files/map-licence.pdf?url&no-inline";
import mapServiceCosts from "./files/map-service-costs.xlsx?url&no-inline";
import newPhoto from "./files/new-photo.mp3?url&no-inline";
import openSharedTrip from "./files/open-shared-trip.webm?url&no-inline";
import shareButton from "./files/share-button.png?url&no-inline";
import tripOnTablet from "./files/trip-on-tablet.webp?url&no-inline";

const TEXT: Readonly<Record<string, string>> = {
  "example-trip.json": exampleTrip,
  "how-sharing-works.md": howSharingWorks,
  "photo-path.html": photoPath,
  "share-ideas.html": shareIdeas,
  "shared-trips-per-week.csv": sharedTrips,
};

const URLS: Readonly<Record<string, string>> = {
  "ended-link.png": endedLink,
  "map-jumps-back.webp": mapJumpsBack,
  "map-licence.pdf": mapLicence,
  "map-service-costs.xlsx": mapServiceCosts,
  "new-photo.mp3": newPhoto,
  "open-shared-trip.webm": openSharedTrip,
  "share-button.png": shareButton,
  "trip-on-tablet.webp": tripOnTablet,
};

/** The bytes of an example file, or null for a name no example has. */
export async function exampleBytes(name: string): Promise<BlobPart | null> {
  const text = TEXT[name];
  if (text !== undefined) return text;
  const url = URLS[name];
  if (url === undefined) return null;
  const response = await fetch(url);
  return response.ok ? response.blob() : null;
}

/** The files of the example website, by the names its pages use for each other. */
export const GUIDE: Readonly<Record<string, string>> = {
  "coast.svg": coast,
  "guide.js": guideScript,
  "index.html": index,
  "plan.html": plan,
  "share.html": share,
  "style.css": style,
};
