// @effect-diagnostics cryptoRandomUUID:off - The extension runs without an Effect runtime.
const KEY = "profileKey";
const LABEL = "profileLabel";
const MAX_LABEL_CHARS = 80;

interface Brand {
  readonly brand: string;
  readonly version: string;
}

interface UserAgentData {
  readonly brands: ReadonlyArray<Brand>;
  getHighEntropyValues(
    hints: ReadonlyArray<string>,
  ): Promise<{ readonly fullVersionList?: ReadonlyArray<Brand> }>;
}

// Chrome adds a decoy "Not A Brand" entry to the list, spelled differently per release.
const isDecoy = (brand: string) => /not.?a.?brand/i.test(brand);

const pickBrand = (brands: ReadonlyArray<Brand>) =>
  brands.find(({ brand }) => brand !== "Chromium" && !isDecoy(brand)) ??
  brands.find(({ brand }) => brand === "Chromium");

export const browserInfo = async (): Promise<{ name?: string; version?: string }> => {
  const data = (navigator as { readonly userAgentData?: UserAgentData }).userAgentData;
  if (data === undefined) return {};
  const full = await data
    .getHighEntropyValues(["fullVersionList"])
    .then(({ fullVersionList }) => fullVersionList)
    .catch(() => undefined);
  const brand = pickBrand(full ?? data.brands);
  return brand === undefined ? {} : { name: brand.brand, version: brand.version };
};

/** A random id per profile: extension storage is per profile, so it tells profiles apart. */
export const profileKey = async (): Promise<string> => {
  const stored = (await chrome.storage.local.get(KEY))[KEY];
  if (typeof stored === "string" && stored !== "") return stored;
  const created = crypto.randomUUID();
  await chrome.storage.local.set({ [KEY]: created });
  return created;
};

export const profileLabel = async (): Promise<string> => {
  const stored = (await chrome.storage.local.get(LABEL))[LABEL];
  return typeof stored === "string" ? stored : "";
};

export const setProfileLabel = async (label: string) => {
  const trimmed = label.trim().slice(0, MAX_LABEL_CHARS);
  await chrome.storage.local.set({ [LABEL]: trimmed });
  return trimmed;
};

/** The account signed in to this profile, even when Chrome sync is off. */
export const profileEmail = async (): Promise<string | undefined> => {
  try {
    const { email } = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
    return email === "" ? undefined : email;
  } catch {
    return undefined;
  }
};
