/**
 * Converts internal source names to the neutral customer-facing label.
 * Keep this at UI and generated-document boundaries: source keys, URLs, and
 * provenance stay intact for collection and evidentiary traceability.
 */
export function sourceDisplayText(value: string): string {
  return value
    .replace(/(?:www\.)?servicelinkauction\.com/gi, "official publisher host")
    .replace(/servicelink(?:[\s_-]*auction)?/gi, "Public Auction Network")
    .replace(/(?<![./])\bindianriver\b(?![./])/gi, "Indian River")
    .replace(/(?<![./])\bmiamidade\b(?![./])/gi, "Miami-Dade")
    .replace(/(?<![./])\bpalmbeach\b(?![./])/gi, "Palm Beach")
    .replace(/(?<![./])\bsantarosa\b(?![./])/gi, "Santa Rosa")
    .replace(/(?<![./])\bstjohns\b(?![./])/gi, "St. Johns")
    .replace(/(?<![./])\bstlucie\b(?![./])/gi, "St. Lucie");
}
