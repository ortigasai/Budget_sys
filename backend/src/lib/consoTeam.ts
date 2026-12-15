import { RequestCategory } from "@prisma/client";

// Depreciation & Amortization and Interest Expense are uploaded by the Conso
// Team only - no one else may upload them (New Request > SBU Budget, and the
// Forecast upload). Matched by name, not email: accounts' emails change when a
// Microsoft 365 sign-in is linked to them. Keep in step with the frontend's
// lib/consoTeam.ts.
export const CONSO_TEAM_NAMES = ["Laarni Mae G. Tapang", "Princess Vera P. Jumalon"];

export const CONSO_ONLY_CATEGORIES: RequestCategory[] = [RequestCategory.DEPRECIATION_AMORTIZATION, RequestCategory.INTEREST_EXPENSE];

const nameKey = (name: string) => name.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
const CONSO_KEYS = new Set(CONSO_TEAM_NAMES.map(nameKey));

export function isConsoTeamMember(user: { name: string } | null | undefined): boolean {
  return !!user && CONSO_KEYS.has(nameKey(user.name));
}
