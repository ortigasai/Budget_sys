import { RequestCategory, Sbu } from "@prisma/client";
import { prisma } from "../prisma";
import { NPC_UNCOUNTED_STAGES } from "../services/boardCheckReport";

export interface RepeatedUploadLines {
  // Lines of this upload whose Cost Center + GL Account is already in review
  // or approved from another upload, and how many of them also have the same amount.
  lines: number;
  sameAmountLines: number;
  // Where they already are, biggest first.
  uploads: { ticketNumber: string | null; uploadedBy: string; lines: number; amount: number }[];
}

const lineKey = (costCenter: string | null | undefined, glAccount: string | null | undefined) => (costCenter && glAccount ? `${costCenter}|${glAccount}` : null);

/**
 * Lines of an SBU template upload that repeat another upload's for the same
 * category, SBU and year - by anyone. Only requests that count toward the
 * totals are compared (not drafts, returned, rejected or cancelled ones), so
 * these would be counted twice. A warning only; null when nothing repeats.
 */
export async function findRepeatedUploadLines(
  batch: { id: string; fiscalYear: number; sbu: Sbu | null },
  category: RequestCategory,
  rows: { costCenter: string | null; glAccount: string | null; proposedAmount: number }[]
): Promise<RepeatedUploadLines | null> {
  if (!batch.sbu || rows.length === 0) return null;
  const others = await prisma.budgetRequest.findMany({
    where: {
      requestCategory: category,
      sbu: batch.sbu,
      fiscalYear: batch.fiscalYear,
      currentStage: { notIn: NPC_UNCOUNTED_STAGES },
      bulkUploadBatchId: { not: null },
      NOT: { bulkUploadBatchId: batch.id },
    },
    select: {
      bulkUploadBatchId: true,
      ticketNumber: true,
      costCenter: true,
      glAccount: true,
      proposedAmount: true,
      createdBy: { select: { name: true } },
      // Revenue lines carry their codes on an ad-hoc line item.
      expenseLineItem: { select: { costCenter: true, glAccount: true } },
    },
  });

  const mine = new Set(rows.map((r) => lineKey(r.costCenter, r.glAccount)));
  const amountsByKey = new Map<string, number[]>();
  const uploads = new Map<string, RepeatedUploadLines["uploads"][number]>();
  for (const o of others) {
    const key = lineKey(o.costCenter ?? o.expenseLineItem?.costCenter, o.glAccount ?? o.expenseLineItem?.glAccount);
    if (!key || !mine.has(key)) continue;
    amountsByKey.set(key, [...(amountsByKey.get(key) ?? []), o.proposedAmount]);
    const upload = uploads.get(o.bulkUploadBatchId!) ?? { ticketNumber: o.ticketNumber, uploadedBy: o.createdBy.name, lines: 0, amount: 0 };
    upload.lines += 1;
    upload.amount += o.proposedAmount;
    uploads.set(o.bulkUploadBatchId!, upload);
  }
  if (uploads.size === 0) return null;

  const repeated = rows.flatMap((r) => {
    const amounts = amountsByKey.get(lineKey(r.costCenter, r.glAccount) ?? "");
    return amounts ? [amounts.some((a) => Math.abs(a - r.proposedAmount) < 1)] : [];
  });
  return {
    lines: repeated.length,
    sameAmountLines: repeated.filter(Boolean).length,
    uploads: [...uploads.values()].sort((a, b) => b.lines - a.lines),
  };
}
