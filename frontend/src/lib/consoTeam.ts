import type { RequestCategory } from "../api/client";

// Depreciation & Amortization and Interest Expense are uploaded by the Conso
// Team only. Same list as the backend's lib/consoTeam.ts, which enforces it on
// upload - this copy only shows the note and disables the form for others.
export const CONSO_TEAM_NAMES = ["Laarni Mae G. Tapang", "Princess Vera P. Jumalon"];

export const CONSO_ONLY_CATEGORIES: RequestCategory[] = ["DEPRECIATION_AMORTIZATION", "INTEREST_EXPENSE"];

const nameKey = (name: string) => name.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
const CONSO_KEYS = new Set(CONSO_TEAM_NAMES.map(nameKey));

export function isConsoTeamMember(user: { name: string } | null | undefined): boolean {
  return !!user && CONSO_KEYS.has(nameKey(user.name));
}
