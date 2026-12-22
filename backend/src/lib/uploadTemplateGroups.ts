import { RequestCategory, RequestStage } from "@prisma/client";
import { prisma } from "../prisma";
import { HttpError } from "../httpError";
import { SBU_BATCH_CATEGORIES } from "../services/approvalChain";

// An SBU Budget Upload Template (DOE, Commission, Cost of Sales, D&A, Interest
// Expense) is reviewed as one template, not per CC-GL line: its lines are still
// one BudgetRequest each (they finalize to SAP per CC-GL), but they're listed as
// one row and every review action on one of them - approve, return, cancel,
// reassign, finalize - is applied to the whole upload.

type UploadLine = { requestCategory: RequestCategory; bulkUploadBatchId: string | null };

export const isSbuUploadLine = (r: UploadLine) => !!r.bulkUploadBatchId && SBU_BATCH_CATEGORIES.includes(r.requestCategory);

/**
 * The ids an action on `requestId` applies to: the request itself first, then
 * the rest of its upload sitting at the same stage with the same assignee (so
 * a line reassigned or returned on its own before this change isn't swept
 * along). Just [requestId] for anything that isn't an SBU upload line.
 */
export async function uploadLineIds(requestId: string): Promise<string[]> {
  const r = await prisma.budgetRequest.findUniqueOrThrow({ where: { id: requestId } });
  if (!isSbuUploadLine(r)) return [requestId];
  const siblings = await prisma.budgetRequest.findMany({
    where: { bulkUploadBatchId: r.bulkUploadBatchId, currentStage: r.currentStage, status: r.status, assigneeId: r.assigneeId, id: { not: r.id } },
    select: { id: true },
    orderBy: { budgetCode: "asc" },
  });
  return [r.id, ...siblings.map((s) => s.id)];
}

/**
 * Runs `action` on `requestId` and on the rest of its upload. The first line
 * runs alone, so its checks (who may act, due dates, reasons) stop the whole
 * template before anything moves; a later line that still fails is reported.
 */
export async function forWholeUpload<T>(requestId: string, action: (id: string) => Promise<T>): Promise<T> {
  const [first, ...rest] = await uploadLineIds(requestId);
  const result = await action(first);
  const failed: string[] = [];
  for (const id of rest) {
    try {
      await action(id);
    } catch (err) {
      failed.push(err instanceof Error ? err.message : "Unknown error");
    }
  }
  if (failed.length > 0) {
    throw new HttpError(409, `${failed.length} of the template's ${rest.length + 1} lines couldn't be updated: ${[...new Set(failed)].join(" ")}`);
  }
  return result;
}

type Groupable = {
  id: string;
  requestCategory: RequestCategory;
  bulkUploadBatchId: string | null;
  currentStage: RequestStage;
  assigneeId: string | null;
  budgetCode: string | null;
  proposedAmount: number;
  budgetCutAmount: number;
  monthlyAmounts: unknown;
};

/**
 * One row per SBU upload (and stage) instead of one per CC-GL line, in the
 * order the upload's first line appears. The row is the upload's first line
 * with the template's totals, its Budget Code range and every line's id.
 * Everything else is passed through unchanged.
 */
export function collapseUploadLines<T extends Groupable>(rows: T[], key: (r: T) => string = (r) => `${r.bulkUploadBatchId}|${r.currentStage}|${r.assigneeId}`) {
  const groups = new Map<string, T[]>();
  const out: (T | { key: string })[] = [];
  for (const r of rows) {
    if (!isSbuUploadLine(r)) {
      out.push(r);
      continue;
    }
    const k = key(r);
    if (!groups.has(k)) {
      groups.set(k, []);
      out.push({ key: k });
    }
    groups.get(k)!.push(r);
  }
  return out.map((item) => {
    if (!("key" in item && !("id" in item))) return item as T & { uploadLineIds?: string[]; uploadLineCount?: number };
    const lines = groups.get(item.key)!.sort((a, b) => (a.budgetCode ?? "").localeCompare(b.budgetCode ?? "", undefined, { numeric: true }));
    const first = lines[0];
    const months = Array.from({ length: 12 }, (_, i) => lines.reduce((s, l) => s + (Number((l.monthlyAmounts as number[] | null)?.[i]) || 0), 0));
    const codes = lines.map((l) => l.budgetCode).filter(Boolean);
    return {
      ...first,
      proposedAmount: lines.reduce((s, l) => s + l.proposedAmount, 0),
      budgetCutAmount: lines.reduce((s, l) => s + l.budgetCutAmount, 0),
      monthlyAmounts: months,
      budgetCode: codes.length > 1 ? `${codes[0]} – ${codes[codes.length - 1]}` : (codes[0] ?? null),
      costCenter: null,
      glAccount: null,
      uploadLineIds: lines.map((l) => l.id),
      uploadLineCount: lines.length,
    };
  });
}
