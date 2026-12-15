import { RequestCategory, RequestStage } from "@prisma/client";
import { prisma } from "../prisma";

// "Possible duplicate" warnings (a warning only - a second request for the
// same thing can be legitimate). A request counts as a possible duplicate of
// another from the same originating department and fiscal year that isn't
// cancelled or rejected, and that is for:
//   - GAE: the same expense line item (per-company items like Laptop OCC /
//     OCLP / OLC are separate line items, so the company must match too), or
//   - NPC: the same project title (ignoring case) under the same NPC SBU.
// SBU template uploads (DOE, Revenue, ...) are per-SBU batches and aren't
// checked here.

const CLOSED_STAGES: RequestStage[] = [RequestStage.CANCELLED, RequestStage.REJECTED];

export interface DuplicateMatch {
  id: string;
  ticketNumber: string | null;
  currentStage: RequestStage;
  proposedAmount: number;
  createdByName: string;
  createdAt: string;
}

export interface DuplicateKey {
  departmentId: string;
  fiscalYear: number;
  requestCategory: RequestCategory;
  expenseLineItemId?: string | null;
  npcSbu?: string | null;
  projectTitle?: string | null;
}

// Matches for one request (or one about-to-be-made request). excludeIds:
// the request itself, or the rows of the same upload.
export async function findPossibleDuplicates(key: DuplicateKey, excludeIds: string[] = []): Promise<DuplicateMatch[]> {
  const base = {
    departmentId: key.departmentId,
    fiscalYear: key.fiscalYear,
    currentStage: { notIn: CLOSED_STAGES },
    id: { notIn: excludeIds },
  };
  let where;
  if (key.requestCategory === RequestCategory.NPC) {
    if (!key.npcSbu || !key.projectTitle?.trim()) return [];
    where = { ...base, requestCategory: RequestCategory.NPC, npcSbu: key.npcSbu as never, projectTitle: { equals: key.projectTitle.trim(), mode: "insensitive" as const } };
  } else if (key.requestCategory === RequestCategory.GAE && key.expenseLineItemId) {
    where = { ...base, requestCategory: RequestCategory.GAE, expenseLineItemId: key.expenseLineItemId };
  } else {
    return [];
  }
  const rows = await prisma.budgetRequest.findMany({
    where,
    select: { id: true, ticketNumber: true, currentStage: true, proposedAmount: true, createdAt: true, createdBy: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  return rows.map((r) => ({
    id: r.id,
    ticketNumber: r.ticketNumber,
    currentStage: r.currentStage,
    proposedAmount: r.proposedAmount,
    createdByName: r.createdBy.name,
    createdAt: r.createdAt.toISOString(),
  }));
}
