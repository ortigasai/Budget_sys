import { RoleType, type BulkUploadBatch } from "@prisma/client";
import { prisma } from "../prisma";
import { HttpError } from "../httpError";
import type { AuthedUser } from "../middleware/auth";
import { finalizationViewScope } from "./groupScope";
import { ACTIVE_STAGES } from "../services/approvalChain";
import { userCanAct } from "../services/workflowService";

// Deliberately stricter than GET /budget-requests/:id (which has no
// ownership check at all): downloading a bulk upload's original file is
// gated to the uploader, or anyone who can currently see one of the batch's
// resulting requests through an existing surface - My Requests, Inbox, or
// Reviewed by Me - reusing exactly those routes' own visibility rules
// rather than inventing a new one. The Budget Officer and BC&A see every
// SBU upload's lines on the SBU Budget details page, so they get its file at
// any stage. Not SBU Finance members, whose "finalization" access is a
// limited view (finalizationViewScope) - the rules above apply to them.
export async function canAccessBulkUploadBatch(user: AuthedUser, batch: Pick<BulkUploadBatch, "id" | "uploadedById">): Promise<boolean> {
  if (batch.uploadedById === user.id) return true;
  if (user.roles.some((r) => r.roleType === RoleType.BUDGET_OFFICER)) return true;
  if (user.access?.finalization && !(await finalizationViewScope(user))) return true;

  const rows = await prisma.budgetRequest.findMany({
    where: { bulkUploadBatchId: batch.id },
    include: { expenseLineItem: true, reviewDecisions: true },
  });

  return rows.some(
    (r) =>
      r.createdById === user.id ||
      (ACTIVE_STAGES.includes(r.currentStage) && userCanAct(user, r)) ||
      r.reviewDecisions.some((d) => d.decidedById === user.id)
  );
}

export async function assertCanAccessBulkUploadBatch(user: AuthedUser, batch: Pick<BulkUploadBatch, "id" | "uploadedById">) {
  if (!(await canAccessBulkUploadBatch(user, batch))) throw new HttpError(403, "You don't have access to this upload.");
}
