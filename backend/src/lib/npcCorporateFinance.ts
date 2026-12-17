import { RequestCategory, Sbu } from "@prisma/client";

// SBU Finance Validation on NPC Corporate requests (Corporate IT / HR / Admin)
// goes to one named reviewer, not to whoever holds the Corporate SBU Finance
// Officer role - that role still validates every other Corporate request (DOE,
// Commission, ...). Matched by email (unique), as in headcountHrHead.ts.
export const NPC_CORPORATE_FINANCE_REVIEWER_EMAIL = "jumalonpvp@ortigas.com.ph";

export function isNpcCorporate(requestCategory: RequestCategory, sbu: Sbu | null): boolean {
  return requestCategory === RequestCategory.NPC && sbu === Sbu.CORPORATE;
}

export function isNpcCorporateFinanceReviewer(user: { email: string }): boolean {
  return user.email.toLowerCase() === NPC_CORPORATE_FINANCE_REVIEWER_EMAIL;
}
