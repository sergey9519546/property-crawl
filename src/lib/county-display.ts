import { normalizeCountySlug } from "./county-seo.js";

export const CANONICAL_COUNTY_DISPLAY: Record<string, string> = {
  miamidade: "Miami-Dade",
  palmbeach: "Palm Beach",
  stlucie: "St. Lucie",
  stjohns: "St. Johns",
  santarosa: "Santa Rosa",
  indianriver: "Indian River",
  desoto: "DeSoto",
  elpaso: "El Paso",
  losangeles: "Los Angeles",
  sandiego: "San Diego",
  sanfrancisco: "San Francisco",
  santaclara: "Santa Clara",
  santabarbara: "Santa Barbara",
  santacruz: "Santa Cruz",
  sanmateo: "San Mateo",
  sanjoaquin: "San Joaquin",
  sanbernardino: "San Bernardino",
  sanluisobispo: "San Luis Obispo",
  contracosta: "Contra Costa",
  newyork: "New York",
  newcastle: "New Castle",
  newhaven: "New Haven",
  newlondon: "New London",
  stlouis: "St. Louis",
  stcharles: "St. Charles",
  stclair: "St. Clair",
  princegeorges: "Prince George's",
  annearundel: "Anne Arundel",
  fortbend: "Fort Bend",
  eastbatonrouge: "East Baton Rouge",
  westbatonrouge: "West Baton Rouge",
  jodaviess: "Jo Daviess",
  matanuskasusitna: "Matanuska-Susitna",
  isleofwight: "Isle of Wight",
};

export function normalizeCountyMergeKey(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/['’.]+/g, "")
    .replace(/\s+(?:county|parish|borough|municipality|city and county)\s*$/, "")
    .replace(/[-\s]+/g, "")
    .trim();
}

export function cleanCountyDisplay(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\s+(?:county|parish|borough)\s*$/i, "").trim();
  const base = (stripped || trimmed).replace(/\s+/g, " ");
  const compacted = base.toLowerCase().replace(/['’.\-\s]+/g, "");
  if (CANONICAL_COUNTY_DISPLAY[compacted]) {
    return CANONICAL_COUNTY_DISPLAY[compacted];
  }
  if (base === base.toLowerCase() || base === base.toUpperCase()) {
    return normalizeCountySlug(base) || base;
  }
  return base;
}

export function formatSentenceCase(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function formatSlugLabel(raw: string): string {
  const spaced = String(raw || "").trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!spaced) return "";
  return formatSentenceCase(spaced);
}
