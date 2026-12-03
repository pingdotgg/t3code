import {
  KIN_EXPORT_HOLDS,
  KIN_EXPORT_LEAVES,
  KinCompanyBank,
  KinCompanyProfileData,
  KinCompanyTax,
  KinCountryCardState,
  KinCountryCode,
  type KinCompanyProfile,
  type KinCompanyProfileSetInput,
  type KinOrgId,
  type KinWidget,
  type KinWidgetId,
} from "@t3tools/contracts";
import { kinRateDay } from "./kinCurrency.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The company's legal and bank details, as the owner reads and edits them in Settings. */

export const KIN_COMPANY = {
  loading: "Loading company details",
  title: "Company details",
  summary: "Legal name, tax ids and bank details",
  private:
    "Private. Only the owner and co-owners see these. Agents read them only when asked for something that needs them, like an invoice.",
  loadFailed: "Couldn't load your company details",
  edit: "Edit",
  save: "Save",
  cancel: "Cancel",
  saved: "Saved.",
  notSet: "Not set",
  /** Under a section with a gap: what the gap blocks. */
  invoicesNeed: "Invoices need what's marked Not set.",
  notRegistered: "Not registered for GST",
  timeZone: "Time zone",
  timeZoneUse: "Check-ins, due days and your agents' times follow it.",
  /** How it changes: the owner's device sets it once per app run (`createKinOwnerTimeZoneSync`). */
  timeZoneFollows:
    "It follows the time zone of the phone or computer the owner last opened Avalon Flow on.",
  timeZoneFromHost:
    "None set yet, so Avalon Flow uses the computer's. Open Avalon Flow on your phone to set yours.",
  empty: "Nothing here yet. Add what goes on your invoices.",
  /** The phone reads these; they are changed on the computer. */
  onComputer: "Change these, the brand and the templates in Avalon Flow on your computer.",
  /** A new company's suggested country, the device's, which it takes only with a tap. */
  useCountry: (name: string) => `Use ${name}?`,
  country: "Country",
  countryPick: "Pick a country",
  countrySearch: "Find a country",
  countryNoMatch: "No country matches that.",
  changed:
    "These changed while you were editing. What you typed is still here. Check what's new, then save again.",
  onlyOwner: {
    title: "Company details aren't open to you",
    detail: "Company details are kept by whoever runs this Avalon Flow.",
  },
  noKin: {
    title: "No company here",
    detail: "Connect to the computer that runs your Avalon Flow to see its company details.",
  },
  export: {
    title: "Your data",
    detail: KIN_EXPORT_HOLDS,
    leaves: KIN_EXPORT_LEAVES,
    action: "Download everything",
    preparing: "Preparing…",
    started: "Your download has started.",
    failed: "Couldn't start the download.",
    share: "Download and share",
  },
};

/** Web Settings → Company details, said to whoever runs the company. */
export const KIN_COMPANY_SETTINGS = {
  purpose:
    "Your company's details for invoices and receipts. Only you and your co-owners see them.",
  company: "Company",
  companyDetail: "Agents read these only for work that needs them, like an invoice.",
  bank: "Bank account",
  bankNeeded: "Invoices need it",
  legalName: "Name and address",
  notSet: "Not set",
  editTitle: "Edit company details",
  /** The first time, while nothing is filled in. */
  add: "Add company details",
  save: "Save details",
  countryHelp: "Type a country's name or code, such as India or GB.",
  exportRow: "Download everything",
  exportDetail: "A copy of your company's work in Avalon Flow, in one zip",
  exportSubmit: "Download",
  timeAndLimits: "Time and limits",
  timeZoneDetail: (zone: string) => `${zone} · check-ins and due days follow it`,
  timeZoneFromHost: (zone: string) => `${zone}, this computer's · none set yet`,
  timeZoneFailed: "Couldn't change the time zone.",
  takeZone: (zone: string) => `Use ${zone}`,
};

export type KinCompanyFieldId =
  | "legalName"
  | "tradeName"
  | "address"
  | "country"
  | "financialYearStartMonth"
  | "taxName"
  | "taxRate"
  | "gstin"
  | "notRegistered"
  | "pan"
  | "placeOfSupply"
  | "sac"
  | "lutNumber"
  | "lutDate"
  | "accountName"
  | "accountNumber"
  | "ifsc"
  | "bankName"
  | "branch"
  | "upi";

export type KinCompanyDraft = Readonly<Record<KinCompanyFieldId, string>>;

interface FieldSpec {
  readonly id: KinCompanyFieldId;
  readonly label: string;
  readonly placeholder?: string;
  readonly multiline?: true;
  /** Ids written in capitals with no spaces. */
  readonly code?: true;
  /** A calendar day, picked rather than typed. */
  readonly day?: true;
  readonly problem?: string;
  /** Shown only for a company in India, or only for one elsewhere. */
  readonly india?: boolean;
  /** An invoice needs it: read as "Not set" while empty, so a gap is seen. */
  readonly invoice?: true;
  /** A yes-or-no choice: the draft holds "yes" or "". */
  readonly choice?: true;
  /** Means something only for a company registered for its tax: no gap and no field without it. */
  readonly registered?: true;
}

/** The form in the order an invoice needs it. */
const KIN_COMPANY_SECTIONS: ReadonlyArray<{
  readonly title: string;
  readonly fields: ReadonlyArray<FieldSpec>;
}> = [
  {
    title: "Company",
    fields: [
      { id: "legalName", label: "Legal name", invoice: true },
      { id: "tradeName", label: "Trading name" },
      {
        id: "address",
        label: "Registered address",
        placeholder: "Street, city and postal code",
        multiline: true,
        invoice: true,
      },
    ],
  },
  {
    title: "Tax",
    fields: [
      {
        id: "country",
        label: "Country",
        placeholder: "Pick a country",
        invoice: true,
        problem: "Pick a country from the list, or type its name or code.",
      },
      {
        id: "financialYearStartMonth",
        label: "Financial year starts in",
        placeholder: "Month",
        problem: "Name the month the year starts in, like January or April.",
      },
      {
        id: "taxName",
        label: "Tax charged",
        placeholder: "Name of the tax",
        india: false,
        problem: "Name the tax in 40 characters or fewer, like VAT.",
      },
      {
        id: "taxRate",
        label: "Tax rate, in percent",
        india: false,
        problem: "Write the rate as a percent from 0 to 100, like 20 or 7.5.",
      },
      {
        id: "gstin",
        label: "GSTIN",
        india: true,
        code: true,
        invoice: true,
        problem: "A GSTIN is 15 characters, like 29ABCDE1234F1Z5.",
      },
      { id: "notRegistered", label: "Not registered for GST", india: true, choice: true },
      {
        id: "pan",
        india: true,
        label: "PAN",
        code: true,
        problem: "A PAN is 10 characters, like ABCDE1234F.",
      },
      {
        id: "placeOfSupply",
        india: true,
        label: "Place of supply",
        invoice: true,
        registered: true,
      },
      {
        id: "sac",
        india: true,
        registered: true,
        label: "Usual SAC code",
        problem: "A SAC code is 4 to 8 digits.",
      },
      {
        id: "lutNumber",
        india: true,
        registered: true,
        label: "LUT ARN, for exports",
        code: true,
        problem: "An LUT ARN is 8 to 20 letters and digits.",
      },
      {
        id: "lutDate",
        india: true,
        registered: true,
        label: "LUT filed on",
        day: true,
        problem: "Write the day as YYYY-MM-DD, like 2026-04-01.",
      },
    ],
  },
  {
    title: "Bank",
    fields: [
      { id: "accountName", label: "Account name", invoice: true },
      {
        id: "accountNumber",
        label: "Account number",
        code: true,
        invoice: true,
        problem: "An account number is 6 to 34 letters and digits.",
      },
      {
        id: "ifsc",
        india: true,
        label: "IFSC",
        code: true,
        invoice: true,
        problem: "An IFSC is 11 characters, like HDFC0001234.",
      },
      { id: "bankName", label: "Bank", invoice: true },
      { id: "branch", label: "Branch" },
      {
        id: "upi",
        india: true,
        label: "UPI ID",
        placeholder: "name@bank",
        problem: "A UPI ID looks like name@bank.",
      },
    ],
  },
];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
/** A month typed as its name, its first three letters or its number. */
const monthOf = (text: string): number | null => {
  const typed = text.trim().toLowerCase();
  if (/^\d{1,2}$/.test(typed))
    return Number(typed) >= 1 && Number(typed) <= 12 ? Number(typed) : null;
  const index = MONTHS.findIndex(
    (name) => typed.length >= 3 && name.toLowerCase().startsWith(typed),
  );
  return index === -1 ? null : index + 1;
};
const MONEY_FIELDS = ["country", "financialYearStartMonth", "taxName", "taxRate"] as const;
const isMoneyField = (id: KinCompanyFieldId): id is (typeof MONEY_FIELDS)[number] =>
  (MONEY_FIELDS as ReadonlyArray<string>).includes(id);

const BANK = ["accountName", "accountNumber", "ifsc", "bankName", "branch", "upi"] as const;
const isBank = (id: KinCompanyFieldId): id is (typeof BANK)[number] =>
  (BANK as ReadonlyArray<string>).includes(id);

const valid: Record<KinCompanyFieldId, (value: string | null) => boolean> = {
  country: Schema.is(Schema.NullOr(KinCountryCode)),
  financialYearStartMonth: (value) => value !== null && monthOf(value) !== null,
  taxName: Schema.is(Schema.NullOr(KinCompanyTax.fields.name)),
  taxRate: Schema.is(KinCompanyTax.fields.rate),
  legalName: Schema.is(KinCompanyProfileData.fields.legalName),
  tradeName: Schema.is(KinCompanyProfileData.fields.tradeName),
  address: Schema.is(KinCompanyProfileData.fields.address),
  gstin: Schema.is(KinCompanyProfileData.fields.gstin),
  notRegistered: () => true,
  pan: Schema.is(KinCompanyProfileData.fields.pan),
  placeOfSupply: Schema.is(KinCompanyProfileData.fields.placeOfSupply),
  sac: Schema.is(KinCompanyProfileData.fields.sac),
  lutNumber: Schema.is(KinCompanyProfileData.fields.lutNumber),
  lutDate: Schema.is(KinCompanyProfileData.fields.lutDate),
  accountName: Schema.is(KinCompanyBank.fields.accountName),
  accountNumber: Schema.is(KinCompanyBank.fields.accountNumber),
  ifsc: Schema.is(KinCompanyBank.fields.ifsc),
  bankName: Schema.is(KinCompanyBank.fields.bankName),
  branch: Schema.is(KinCompanyBank.fields.branch),
  upi: Schema.is(KinCompanyBank.fields.upi),
};

const YES = "yes";
const stored = (profile: KinCompanyProfile, id: KinCompanyFieldId): string | null => {
  if (isBank(id)) return profile.bank[id];
  switch (id) {
    case "country":
      return profile.country ?? null;
    case "financialYearStartMonth":
      return MONTHS[(profile.financialYearStartMonth ?? 4) - 1] ?? null;
    case "taxName":
      return profile.tax?.name ?? null;
    case "taxRate":
      return profile.tax?.rate ?? null;
    case "notRegistered":
      return profile.taxRegistered === false ? YES : null;
    default:
      return profile[id] ?? null;
  }
};

/** This device's region, such as GB from en-GB; null where its locale names none. */
export function kinDeviceRegion(): string | null {
  try {
    const locale =
      (typeof navigator === "undefined" ? undefined : navigator.language) ??
      Intl.DateTimeFormat().resolvedOptions().locale;
    return /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?-([A-Z]{2})\b/.exec(locale)?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface KinCountryChoice {
  readonly code: string;
  readonly name: string;
}

// Supranational groups, unknown, and ISO user-assigned ranges (AA, QM-QZ, X?) are not countries.
const NON_COUNTRY_CODES: ReadonlySet<string> = new Set(["AA", "EU", "EZ", "UN", "ZZ"]);
const isCountryCode = (code: string) =>
  /^[A-Z]{2}$/.test(code) &&
  !code.startsWith("X") &&
  !(code >= "QM" && code <= "QZ") &&
  !NON_COUNTRY_CODES.has(code);

const foldCountry = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

interface CountryEntry extends KinCountryChoice {
  readonly folded: string;
  readonly shortFolded: string | null;
}

let cachedDisplayNames: Intl.DisplayNames | null | undefined;
let cachedCountries: ReadonlyArray<CountryEntry> | null = null;

const regionDisplayNames = (): Intl.DisplayNames | null => {
  if (cachedDisplayNames !== undefined) return cachedDisplayNames;
  try {
    cachedDisplayNames = new Intl.DisplayNames(undefined, { type: "region", fallback: "none" });
  } catch {
    cachedDisplayNames = null;
  }
  return cachedDisplayNames;
};

const canonicalRegion = (code: string): string => {
  try {
    return new Intl.Locale(`und-${code}`).region ?? code;
  } catch {
    return code;
  }
};

const countryEntries = (): ReadonlyArray<CountryEntry> => {
  if (cachedCountries !== null) return cachedCountries;
  const names = regionDisplayNames();
  if (names === null) {
    cachedCountries = [];
    return cachedCountries;
  }
  let shortNames: Intl.DisplayNames | null = null;
  try {
    shortNames = new Intl.DisplayNames(undefined, {
      type: "region",
      style: "short",
      fallback: "none",
    });
  } catch {
    shortNames = null;
  }
  const list: Array<CountryEntry> = [];
  for (let first = 65; first <= 90; first++) {
    for (let second = 65; second <= 90; second++) {
      const code = String.fromCharCode(first, second);
      if (!isCountryCode(code)) continue;
      // Drop deprecated and alias codes (such as UK -> GB, DD -> DE, FX -> FR) so each country appears once.
      if (canonicalRegion(code) !== code) continue;
      const name = names.of(code);
      if (name === undefined || name === code) continue;
      const short = shortNames?.of(code);
      const folded = foldCountry(name);
      const shortFolded =
        short !== undefined && short !== code && foldCountry(short) !== folded
          ? foldCountry(short)
          : null;
      list.push({ code, name, folded, shortFolded });
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  cachedCountries = list;
  return cachedCountries;
};

/** Every real country `Intl.DisplayNames` knows, sorted by name, computed once. */
export const kinCountries = (): ReadonlyArray<KinCountryChoice> => countryEntries();

/**
 * Countries matching `query`, ignoring case and accents: exact code or name match first, then
 * name prefix, then any match in name or code.
 */
export function kinCountryChoices(query: string): ReadonlyArray<KinCountryChoice> {
  const entries = countryEntries();
  const q = foldCountry(query);
  if (q === "") return entries;
  const exact: Array<CountryEntry> = [];
  const prefix: Array<CountryEntry> = [];
  const rest: Array<CountryEntry> = [];
  for (const entry of entries) {
    const code = entry.code.toLowerCase();
    if (code === q || entry.folded === q || entry.shortFolded === q) exact.push(entry);
    else if (
      entry.folded.startsWith(q) ||
      (entry.shortFolded !== null && entry.shortFolded.startsWith(q))
    )
      prefix.push(entry);
    else if (
      entry.folded.includes(q) ||
      (entry.shortFolded !== null && entry.shortFolded.includes(q)) ||
      code.startsWith(q)
    )
      rest.push(entry);
  }
  return [...exact, ...prefix, ...rest];
}

/**
 * The ISO two-letter code for a country typed by its name, short name or code (ignoring case and
 * accents); null when nothing matches.
 */
export function kinCountryCodeOf(text: string): string | null {
  const q = foldCountry(text);
  if (q === "") return null;
  const entries = countryEntries();
  if (entries.length === 0) {
    const upper = text.trim().toUpperCase();
    return isCountryCode(upper) ? upper : null;
  }
  const found = entries.find(
    (entry) => entry.code.toLowerCase() === q || entry.folded === q || entry.shortFolded === q,
  );
  return found?.code ?? null;
}

/**
 * The form as the profile reads. A company that never saved its details is offered `region`, the
 * device's, as its country: saving it brings that country's currency, year and tax. A new company
 * still `waiting` on its country gets it only as a suggestion (`kinCompanyCountrySuggestion`).
 */
export const kinCompanyDraftOf = (
  profile: KinCompanyProfile,
  region: string | null = null,
  waiting = false,
): KinCompanyDraft => {
  const draft = Object.fromEntries(
    KIN_COMPANY_SECTIONS.flatMap((section) =>
      section.fields.map((field) => [
        field.id,
        field.id === "country"
          ? profile.country == null
            ? ""
            : kinCountryName(profile.country)
          : (stored(profile, field.id) ?? ""),
      ]),
    ),
  ) as KinCompanyDraft;
  return !waiting && profile.rev === 0 && region !== null
    ? { ...draft, country: kinCountryName(region) }
    : draft;
};

/** "India" for IN, or the code where this device can't name it. */
export const kinCountryName = (code: string): string => {
  try {
    return regionDisplayNames()?.of(code) ?? code;
  } catch {
    return code;
  }
};

/** The device's country offered while none is typed, taken only with a tap. */
export const kinCountryOffer = (
  typed: string,
  region: string | null,
): { readonly label: string; readonly country: string } | null =>
  region === null || typed.trim() !== "" || !valid.country(region)
    ? null
    : { label: KIN_COMPANY.useCountry(kinCountryName(region)), country: kinCountryName(region) };

/** The country a card offers: what the company's records name, else the device's where they allow it. */
export const kinCountryCardRegion = (
  fits: ReadonlyArray<string> | null,
  device: string | null,
): string | null =>
  fits === null
    ? device
    : fits.length === 1
      ? (fits[0] ?? null)
      : device !== null && fits.includes(device)
        ? device
        : null;

/**
 * The device's country offered to a company still waiting on its own, while none is typed: it is
 * in the draft only once accepted, so a save that didn't choose a country never sets one.
 */
export const kinCompanyCountrySuggestion = (
  draft: KinCompanyDraft,
  region: string | null,
  waiting: boolean,
): { readonly label: string; readonly accept: () => KinCompanyDraft } | null => {
  const offer = waiting ? kinCountryOffer(draft.country, region) : null;
  return offer === null
    ? null
    : { label: offer.label, accept: () => ({ ...draft, country: offer.country }) };
};

/**
 * The form's sections for a company in `country`: India's tax ids only for India, and for a host
 * too old to say; the company's own tax everywhere else.
 */
const kinCompanySections = (country: string | null | undefined) => {
  const india = country === undefined || country === "IN";
  return KIN_COMPANY_SECTIONS.map((section) => ({
    ...section,
    fields: section.fields.filter((field) => field.india === undefined || field.india === india),
  }));
};

/**
 * The draft after a tap on a choice: saying the company isn't registered clears its tax number,
 * and typing a number unsays it.
 */
export const kinCompanyDraftEdit = (
  draft: KinCompanyDraft,
  id: KinCompanyFieldId,
  value: string | boolean,
): KinCompanyDraft => {
  if (id === "notRegistered")
    return value === true
      ? { ...draft, notRegistered: YES, gstin: "" }
      : { ...draft, notRegistered: "" };
  const next = { ...draft, [id]: typeof value === "string" ? value : "" };
  return id === "gstin" && String(value).trim() !== "" ? { ...next, notRegistered: "" } : next;
};

/** The sections while editing: they follow the country typed or picked, once it matches one. */
export const kinCompanyEditSections = (profile: KinCompanyProfile, draft: KinCompanyDraft) => {
  const typed = draft.country.trim();
  const resolved = typed === "" ? null : kinCountryCodeOf(typed);
  const sections = kinCompanySections(
    profile.country === undefined ? undefined : typed === "" ? null : (resolved ?? profile.country),
  );
  if (draft.notRegistered === "") return sections;
  return sections.map((section) => ({
    ...section,
    fields: section.fields.filter((field) => field.registered !== true),
  }));
};

/** Nothing has been filled in yet. */
export const kinCompanyEmpty = (profile: KinCompanyProfile) =>
  Object.entries(kinCompanyDraftOf(profile)).every(
    ([id, value]) => isMoneyField(id as KinCompanyFieldId) || value === "",
  );

/** What was typed as the host keeps it: trimmed, ids in capitals without spaces, empty as none. */
const cleaned = (field: FieldSpec, text: string): string | null => {
  const value = field.code ? text.replace(/[\s-]/g, "").toUpperCase() : text.trim();
  return value === "" ? null : value;
};

/**
 * The edit as the host takes it: only what changed, with `null` clearing a field. `input` is null
 * when nothing changed; `problems` names each field that can't be saved as typed.
 */
export function kinCompanyInput(
  orgId: KinOrgId,
  profile: KinCompanyProfile,
  draft: KinCompanyDraft,
):
  | { readonly ok: true; readonly input: KinCompanyProfileSetInput | null }
  | {
      readonly ok: false;
      readonly problems: Readonly<Partial<Record<KinCompanyFieldId, string>>>;
    } {
  const problems: Partial<Record<KinCompanyFieldId, string>> = {};
  const top: Record<string, unknown> = {};
  const bank: Record<string, string | null> = {};
  const money: Partial<Record<(typeof MONEY_FIELDS)[number], string | null>> = {};
  for (const field of KIN_COMPANY_SECTIONS.flatMap((section) => section.fields)) {
    let value: string | null;
    if (field.id === "country") {
      const raw = draft.country.trim();
      if (raw === "") {
        value = null;
      } else {
        const matched = kinCountryCodeOf(raw);
        if (matched !== null) {
          value = matched;
        } else if (profile.country != null && raw === kinCountryName(profile.country)) {
          value = profile.country;
        } else {
          problems.country = field.problem ?? `${field.label} is not valid.`;
          continue;
        }
      }
    } else {
      value = cleaned(field, draft[field.id]);
    }
    if (value === stored(profile, field.id)) continue;
    if (!valid[field.id](value)) {
      problems[field.id] = field.problem ?? `${field.label} is too long.`;
      continue;
    }
    if (isMoneyField(field.id)) money[field.id] = value;
    else if (field.id === "notRegistered") top.taxRegistered = value === null ? null : false;
    else (isBank(field.id) ? bank : top)[field.id] = value;
  }
  if (money.country !== undefined) top.country = money.country;
  if (money.financialYearStartMonth != null)
    top.financialYearStartMonth = monthOf(money.financialYearStartMonth);
  if (money.taxName !== undefined || money.taxRate !== undefined) {
    const name = money.taxName === undefined ? (profile.tax?.name ?? null) : money.taxName;
    const rate = money.taxRate === undefined ? (profile.tax?.rate ?? null) : money.taxRate;
    if (name === null && rate !== null)
      problems.taxName = "Name the tax this rate is for, like VAT.";
    else
      top.tax =
        name === null ? null : { name, rate, pricesInclude: profile.tax?.pricesInclude ?? null };
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  if (Object.keys(top).length === 0 && Object.keys(bank).length === 0)
    return { ok: true, input: null };
  return {
    ok: true,
    input: {
      orgId,
      rev: profile.rev,
      ...top,
      ...(Object.keys(bank).length === 0 ? {} : { bank }),
    } as KinCompanyProfileSetInput,
  };
}

/** "Apr 1, 2026" for a stored `YYYY-MM-DD`; anything else as it was written. */
const readDay = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? kinRateDay(day) : day);

/** The filled-in fields of a section, to read. */
export function kinCompanyRead(profile: KinCompanyProfile): ReadonlyArray<{
  readonly title: string;
  readonly rows: ReadonlyArray<{
    readonly id: KinCompanyFieldId;
    readonly label: string;
    readonly value: string;
    /** Empty, and an invoice needs it: `value` is "Not set". */
    readonly missing: boolean;
  }>;
}> {
  // A UPI id is a way to be paid too: with one, the account's details are no gap.
  const paid = profile.bank.accountNumber !== null || profile.bank.upi !== null;
  return kinCompanySections(profile.country).map((section) => ({
    title: section.title,
    rows: section.fields.flatMap((field) => {
      if (field.choice) return [];
      // A company not registered has no tax number to set: that is no gap.
      if (field.id === "gstin" && profile.taxRegistered === false)
        return [
          { id: field.id, label: field.label, value: KIN_COMPANY.notRegistered, missing: false },
        ];
      const value = stored(profile, field.id);
      if (value === null && field.registered === true && profile.taxRegistered === false) return [];
      const missing = value === null && field.invoice === true && !(paid && isBank(field.id));
      if (value === null && !missing) return [];
      const shown = value === null ? KIN_COMPANY.notSet : field.day ? readDay(value) : value;
      return [{ id: field.id, label: field.label, value: shown, missing }];
    }),
  }));
}

/**
 * The phone's one screen to read: the country in words and the tax as one line ("VAT at 20%");
 * the year's first month stays on the computer's page.
 */
export function kinCompanyGlance(profile: KinCompanyProfile): ReturnType<typeof kinCompanyRead> {
  const rate = profile.tax?.rate ?? null;
  return kinCompanyRead(profile)
    .map((section) => ({
      ...section,
      rows: section.rows.flatMap((row) => {
        if (row.id === "financialYearStartMonth" || row.id === "taxRate") return [];
        if (row.missing) return [row];
        if (row.id === "country") return [{ ...row, value: kinCountryName(row.value) }];
        if (row.id === "taxName" && rate !== null)
          return [{ ...row, value: `${row.value} at ${rate}%` }];
        return [row];
      }),
    }))
    .filter((section) => section.rows.length > 0);
}

/** The card that asks an older company's owners for its country, once a round. */
export const KIN_COUNTRY_ASK = {
  question: (company: string) =>
    `Which country is ${company} in? It sets tax words and date formats.`,
  country: "Country",
  choose: "Choose a country",
  save: "Save",
  notNow: "Not now",
  chose: (name: string, country: string) => `${name} chose ${country}.`,
  notNowAgain: (by: string) => `${by} said not now. Avalon Flow asks again in 30 days.`,
  notNowDone: (by: string) =>
    `${by} said not now. Avalon Flow won't ask again; Settings, Company details has it.`,
  setElsewhere: (country: string) => `Set to ${country} in Settings.`,
  failed: "Couldn't save the country.",
};

/** How a country card closed, in one line. */
export const kinCountryAskLine = (
  answered: NonNullable<KinCountryCardState["answered"]>,
): string => {
  switch (answered._tag) {
    case "chose":
      return KIN_COUNTRY_ASK.chose(answered.by, kinCountryName(answered.country));
    case "not_now":
      return answered.round === 1
        ? KIN_COUNTRY_ASK.notNowAgain(answered.by)
        : KIN_COUNTRY_ASK.notNowDone(answered.by);
    case "set":
      return KIN_COUNTRY_ASK.setElsewhere(kinCountryName(answered.country));
  }
};

export interface KinCountryCardView {
  readonly orgId: KinOrgId;
  readonly widgetId: KinWidgetId;
  readonly question: string;
  /** Still waiting on an answer: the picker and its buttons show. */
  readonly open: boolean;
  /** How it was answered; null while open, or when it closed unanswered. */
  readonly closed: string | null;
  /** The countries the company's records allow; null when the host doesn't say. */
  readonly fits: ReadonlyArray<string> | null;
  readonly accessibilityLabel: string;
}

const decodeCountryCard = Schema.decodeUnknownOption(KinCountryCardState);

export function kinCountryCardView(widget: KinWidget): KinCountryCardView | null {
  const decoded = decodeCountryCard(widget.state);
  if (Option.isNone(decoded)) return null;
  const { company, answered } = decoded.value;
  const question = KIN_COUNTRY_ASK.question(company);
  const closed = answered === undefined ? null : kinCountryAskLine(answered);
  return {
    orgId: widget.orgId,
    widgetId: widget.widgetId,
    question,
    open: answered === undefined && widget.closedAt === null,
    closed,
    fits: decoded.value.fits ?? null,
    accessibilityLabel: closed === null ? question : `${question} ${closed}`,
  };
}
