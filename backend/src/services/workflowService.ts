import { DueDateStage, RequestStage, ReviewDecisionType } from "@prisma/client";
import { prisma } from "../prisma";
import { HttpError } from "../httpError";
import { computeDepartmentalCap } from "./budgetCalcService";
import { determineRequiresCfoApproval } from "./mobilePolicyService";
import { getFiscalCycle } from "../lib/fiscalCycle";
import { uploadCostCenterPlanning } from "./sapMockAdapter";
import type { AuthedUser } from "../middleware/auth";
import { assigneeForStage, canActOnStage, chainFor, isCustomGaeRequest, nextStageAfter, previousStageBefore, SBU_BATCH_CATEGORIES, sfSelfSkips, type ChainRequest } from "./approvalChain";

const DUE_DATE_STAGE_LABELS: Record<DueDateStage, string> = {
  FINALIZE_FORECAST: "Finalize Forecast",
  REQUEST_AND_AUTHORIZATION: "Departmental Request Creation & Authorization",
  CENTRALIZED_L1_REVIEW: "Centralized First-Level Review",
  CENTRALIZED_HEAD_REVIEW: "Centralized Department Head Review",
  BCA_AND_FINALIZATION: "BC&A Head Approval & Technical Review/Finalization",
};

// Notes_2 item 6: "When a workflow stage's due date passes without action —
// block actions." No-ops if the Budget Officer hasn't configured a due date
// for that stage yet.
export async function assertDueDateNotPassed(stage: DueDateStage) {
  const config = await prisma.workflowStageConfig.findUnique({ where: { stage } });
  if (config && config.dueDate.getTime() < Date.now()) {
    throw new HttpError(
      409,
      `The due date for "${DUE_DATE_STAGE_LABELS[stage]}" (${config.dueDate.toLocaleDateString()}) has passed. The Budget Officer must move the due date before this action can proceed.`
    );
  }
}

// FR-1.15 #2 — the Budget Officer's manual open/close gate on the budget
// cycle. Only blocks creating new requests; requests already in flight are
// unaffected. No config row yet means the cycle defaults to open.
export async function assertCycleOpen() {
  const config = await prisma.fiscalCycleConfig.findUnique({ where: { id: "singleton" } });
  if (config && !config.cycleOpen) {
    throw new HttpError(
      409,
      `The ${config.targetCalendarYear} budget cycle is closed. The Budget Officer must reopen it before new requests can be created.`
    );
  }
}

interface ExtraField {
  label: string;
  required: boolean;
  type?: "TEXT" | "NUMBER" | "DROPDOWN";
  options?: { label: string; value: number | null }[];
}

async function logDecision(
  budgetRequestId: string,
  stage: RequestStage,
  decision: ReviewDecisionType,
  decidedById: string,
  comment?: string | null,
  // Where a RETURN sent the request - null means back to the requestor (DRAFT). Ignored otherwise.
  targetStage?: RequestStage | null
) {
  await prisma.reviewDecision.create({
    data: { budgetRequestId, stage, decision, decidedById, comment: comment ?? null, targetStage: decision === "RETURN" ? (targetStage ?? null) : null },
  });
}

function requireStage(actual: RequestStage, expected: RequestStage) {
  if (actual !== expected) {
    throw new HttpError(409, `Request is at stage ${actual}, expected ${expected}.`);
  }
}

export async function submitRequest(requestId: string) {
  const request = await prisma.budgetRequest.findUniqueOrThrow({
    where: { id: requestId },
    include: { expenseLineItem: true, attachments: true },
  });
  requireStage(request.currentStage, RequestStage.DRAFT);
  if (request.requestCategory === "REVENUE") {
    throw new HttpError(400, "Revenue requests are submitted as a batch - use the Revenue upload flow's Submit action instead.");
  }
  await assertDueDateNotPassed(DueDateStage.REQUEST_AND_AUTHORIZATION);

  // An expense that isn't in the standard list only needs its name - it goes
  // to the Budget Officer, who sets it up (see approvalChain.ts's chainFor).
  const customGae = isCustomGaeRequest(request);
  // A line of an uploaded SBU template may be zero or negative (an unused
  // account, a credit): it's the upload's total that has to be greater than 0
  // (checked by the batch Submit, doeBatches.ts) - same rule as Revenue.
  const sbuUploadLine = !!request.bulkUploadBatchId && SBU_BATCH_CATEGORIES.includes(request.requestCategory);
  if (request.proposedAmount <= 0 && !customGae && !sbuUploadLine) {
    const { targetCalendarYear } = await getFiscalCycle();
    throw new HttpError(400, `${targetCalendarYear} Proposed Amount must be greater than 0 to submit.`);
  }
  if (!request.businessJustification?.trim() && !customGae) {
    throw new HttpError(400, "Business Justification is mandatory.");
  }

  // NPC requests don't need supporting attachments at any amount (user
  // direction) - the documentation threshold applies to the other categories.
  const docThreshold = request.requestCategory === "NPC" ? null : await prisma.documentationThresholdConfig.findUnique({ where: { id: "singleton" } });
  if (docThreshold && request.proposedAmount > docThreshold.amount && request.attachments.length === 0) {
    throw new HttpError(
      400,
      `Supporting attachments are mandatory for requests over PHP ${docThreshold.amount.toLocaleString(undefined, { maximumFractionDigits: 0 })}.`
    );
  }

  const extraFieldsConfig = (request.expenseLineItem?.extraFieldsConfig as unknown as ExtraField[]) ?? [];
  const otherFields = (request.otherRequiredFields as Record<string, string>) ?? {};

  // Mirrors StandardRequestTab.tsx's usesHeadcountTable rule exactly: a
  // Headcount + rate NUMBER pair (Driver/Messenger/Operator, Drivers' Meal
  // Allowance, etc.), no DROPDOWN field. Those line items render the
  // repeatable Headcount & Rate table instead of the flat form, so their
  // values land in otherRequiredFields under "Row N <label>" keys (see
  // headcountRowsToFields) - the plain field.label lookup below would never
  // find them, and always reject a fully-filled-out request.
  const hasDropdownField = extraFieldsConfig.some((f) => f.type === "DROPDOWN");
  const headcountField = extraFieldsConfig.find((f) => f.label === "Headcount");
  const rateField = extraFieldsConfig.find((f) => f.label !== "Headcount" && f.type === "NUMBER");
  const usesHeadcountTable = !!(
    headcountField &&
    rateField &&
    request.expenseLineItem?.spendGridComputation &&
    !hasDropdownField
  );

  if (usesHeadcountTable) {
    const hasCompleteRow = Object.keys(otherFields).some((key) => {
      const match = key.match(/^Row (\d+) Headcount$/);
      if (!match) return false;
      return otherFields[key]?.trim() && otherFields[`Row ${match[1]} ${rateField!.label}`]?.trim();
    });
    if (!hasCompleteRow) {
      throw new HttpError(400, "At least one Headcount & Rate row must be filled out.");
    }
  } else {
    for (const field of extraFieldsConfig) {
      if (field.required && !otherFields[field.label]?.trim()) {
        throw new HttpError(400, `Field "${field.label}" is required for this expense line item.`);
      }
    }
  }

  const requiresCfoApproval = await determineRequiresCfoApproval(extraFieldsConfig as any, otherFields);

  // A Centralized Department Requestor initiating a GAE request for their own
  // centralized department has no separate Department Head - their own Submit
  // sends it straight to their Centralized Department Head (see
  // approvalChain.ts's chainFor - no Centralized L1 Review stage).
  // (Not for an expense that isn't in the standard list - that goes to the
  // Budget Officer only, with no approver to pick.)
  let ownDeptInitiated = false;
  if (request.requestCategory === "GAE" && !isCustomGaeRequest(request)) {
    const creatorRoles = await prisma.roleAssignment.findMany({
      where: {
        userId: request.createdById,
        departmentId: request.expenseLineItem!.ownerDepartmentId,
        roleType: { in: ["CENTRALIZED_BUDGET_PREPARER", "CENTRALIZED_FIRST_LEVEL_REVIEWER"] },
      },
    });
    ownDeptInitiated = creatorRoles.length > 0;
  }
  // A 2nd Centralized Department Head on the line item's owning department
  // adds a second Centralized Department Head Review after the first.
  const centralizedHead2Review =
    request.requestCategory === "GAE" &&
    !isCustomGaeRequest(request) &&
    !!request.expenseLineItem &&
    (await prisma.roleAssignment.count({ where: { departmentId: request.expenseLineItem.ownerDepartmentId, roleType: "CENTRALIZED_DEPARTMENT_HEAD_2" } })) > 0;
  // SBU Budget Upload Template and NPC: no approving your own request at the SBU Finance stages (see sfSelfSkips).
  const { skipSfValidation, skipSfHeadReview } = await sfSelfSkips(request);
  const chainReq = { ...request, requiresCfoApproval, ownDeptInitiated, centralizedHead2Review, skipSfValidation, skipSfHeadReview };
  const chain = chainFor(chainReq);
  if (chain[0] === RequestStage.DEPT_HEAD_REVIEW && !request.departmentHeadId) {
    throw new HttpError(400, 'Select a "Department Head / Approver" for this request.');
  }
  if (chain.includes(RequestStage.SBU_HEAD_REVIEW) && !request.sbuHeadId) {
    throw new HttpError(400, 'Select an "SBU or Division Head" for this request.');
  }
  // Nothing to pick when Centralized Head Review is skipped (see chainFor).
  if (ownDeptInitiated && chain.includes(RequestStage.CENTRALIZED_HEAD_REVIEW) && !request.centralizedHeadId) {
    throw new HttpError(400, 'Select a "Centralized Department Head" for this request.');
  }
  return prisma.budgetRequest.update({
    where: { id: requestId },
    data: { currentStage: chain[0], status: "IN_REVIEW", requiresCfoApproval, ownDeptInitiated, centralizedHead2Review, skipSfValidation, skipSfHeadReview, assigneeId: assigneeForStage(chainReq, chain[0]) },
  });
}

// submitRequest above throws these when the request is missing a reviewer
// that's only ever picked on the request's own screen (Department Head /
// Approver, SBU or Division Head, Centralized Department Head) - a bulk
// upload or batch Submit has no column/step for that, so callers that
// auto-submit many rows at once (bulkUpload.ts, doeBatches.ts's batch
// Submit) use this to tell "needs a person picked on-screen, leave as
// DRAFT" apart from a genuine failure, same treatment the attachment-
// threshold case already got before this existed.
export function isPostUploadReviewerError(err: unknown): boolean {
  return (
    err instanceof HttpError &&
    /attachments|Department Head \/ Approver|SBU or Division Head|Centralized Department Head/.test(err.message)
  );
}




const DUE_DATE_BY_STAGE: Partial<Record<RequestStage, DueDateStage>> = {
  [RequestStage.DEPT_HEAD_REVIEW]: DueDateStage.REQUEST_AND_AUTHORIZATION,
  [RequestStage.CENTRALIZED_L1_REVIEW]: DueDateStage.CENTRALIZED_L1_REVIEW,
  [RequestStage.CENTRALIZED_HEAD_REVIEW]: DueDateStage.CENTRALIZED_HEAD_REVIEW,
  [RequestStage.CENTRALIZED_HEAD_2_REVIEW]: DueDateStage.CENTRALIZED_HEAD_REVIEW,
  [RequestStage.BUDGET_OFFICER_VALIDATION]: DueDateStage.BCA_AND_FINALIZATION,
  [RequestStage.BUDGET_OFFICER_ROUTING]: DueDateStage.BCA_AND_FINALIZATION,
  [RequestStage.BCA_HEAD_REVIEW]: DueDateStage.BCA_AND_FINALIZATION,
  [RequestStage.BUDGET_OFFICER_REVIEW]: DueDateStage.BCA_AND_FINALIZATION,
};

async function loadForChain(requestId: string) {
  return prisma.budgetRequest.findUniqueOrThrow({ where: { id: requestId }, include: { expenseLineItem: true } });
}

/** Whether `user` may act on the request's current stage - drives the Inbox and the decision buttons. */
export function userCanAct(user: AuthedUser, request: ChainRequest & { currentStage: RequestStage }) {
  return canActOnStage(user, request, request.currentStage);
}

/** Whether `user` may cancel an open request: the requestor at any stage, or whoever the current stage is assigned to. */
export function userCanCancel(user: AuthedUser, request: ChainRequest & { currentStage: RequestStage; createdById: string }) {
  if (request.currentStage === RequestStage.APPROVED || request.currentStage === RequestStage.CANCELLED || request.currentStage === RequestStage.REJECTED) return false;
  return request.createdById === user.id || canActOnStage(user, request, request.currentStage);
}

function assertCanAct(user: AuthedUser, request: ChainRequest & { currentStage: RequestStage }) {
  if (!canActOnStage(user, request, request.currentStage)) {
    throw new HttpError(403, "This request is not assigned to you at its current stage.");
  }
}

function moveTo(request: ChainRequest, stage: RequestStage | null) {
  if (stage === null) return { currentStage: RequestStage.DRAFT, status: "RETURNED" as const, assigneeId: null };
  return { currentStage: stage, assigneeId: assigneeForStage(request, stage) };
}

/**
 * The actions available at every stage of the approval chain: proceed to the
 * next stage, return to the previous stage, or return to the requestor.
 * (Finalize & Upload at the last stage stays in finalizeAtStep5.)
 */
export async function decideRequest(
  requestId: string,
  user: AuthedUser,
  decision: "APPROVE" | "RETURN_PREVIOUS" | "RETURN_REQUESTOR",
  comment?: string
) {
  const request = await loadForChain(requestId);
  assertCanAct(user, request);
  const stage = request.currentStage;
  if (stage === RequestStage.BUDGET_OFFICER_REVIEW && decision === "APPROVE") {
    throw new HttpError(409, "Use Finalize & Upload in Budget Finalization to complete this request.");
  }
  const dueDate = DUE_DATE_BY_STAGE[stage];
  if (dueDate) await assertDueDateNotPassed(dueDate);

  if (decision !== "APPROVE") {
    if (!comment?.trim()) throw new HttpError(400, "A reason is required to return this request.");
    const target = decision === "RETURN_REQUESTOR" ? null : previousStageBefore(request, stage);
    await logDecision(requestId, stage, "RETURN", user.id, comment, target);
    return prisma.budgetRequest.update({ where: { id: requestId }, data: moveTo(request, target) });
  }

  if (stage === RequestStage.CENTRALIZED_L1_REVIEW) {
    // GAE-only stage - SBU-batch categories (raw Cost Center/GL Account) never reach it.
    const { forecastYear } = await getFiscalCycle();
    // isForecastCompleteForDepartment only ever becomes true via the full
    // per-department Submit -> Head Review -> Budget Officer Review chain
    // (forecastWorkflowService.ts's budgetOfficerDecision is the only place
    // that sets HistoricalActuals.forecastCompletedAt). 2026 never runs that
    // chain at all - the Budget Officer enters it directly via Upload
    // Completed Template instead (same restriction as PATCH
    // /forecast/entries/:id and POST /forecast/:departmentId/submit above),
    // so this gate would otherwise block every GAE request at this stage
    // for the entire cycle regardless of how complete the uploaded data is.
    // Keyed off forecastYear, not hardcoded, so it lifts on its own once the
    // cycle rolls to forecastYear 2027 and the normal per-department
    // approval chain resumes.
    const forecastReady = forecastYear === 2026 || (await isForecastCompleteForDepartment(request.expenseLineItem!.ownerDepartmentId));
    if (!forecastReady) {
      throw new HttpError(
        409,
        `The ${forecastYear} Remaining Months Forecast must be completed for this department before Centralized Department Requestor/Reviewer review can proceed.`
      );
    }
  }
  const next = nextStageAfter(request, stage);
  if (!next) throw new HttpError(409, "There is no next stage for this request.");
  await logDecision(requestId, stage, "APPROVE", user.id, comment);
  return prisma.budgetRequest.update({ where: { id: requestId }, data: moveTo(request, next) });
}

/** Hand the current stage to any other person (the workbook: "reassign current stage to anyone"). */
export async function reassignRequest(requestId: string, user: AuthedUser, assigneeId: string, comment?: string) {
  const request = await loadForChain(requestId);
  assertCanAct(user, request);
  const target = await prisma.user.findUnique({ where: { id: assigneeId } });
  if (!target) throw new HttpError(400, "Unknown user.");
  await logDecision(requestId, request.currentStage, "REASSIGN", user.id, `Reassigned to ${target.name}${comment ? ` - ${comment}` : ""}`);
  return prisma.budgetRequest.update({ where: { id: requestId }, data: { assigneeId } });
}

// The requestor can cancel while the request is still theirs (draft, or before
// its first reviewer has acted); whoever the current stage is assigned to can
// cancel it too ("cancel ticket" is available in all stages).
export async function cancelRequest(requestId: string, user: AuthedUser, comment?: string) {
  const request = await loadForChain(requestId);
  if (request.requestCategory === "REVENUE") {
    throw new HttpError(400, "Revenue requests are cancelled as a batch - use the Revenue upload flow's Cancel action instead.");
  }
  if (request.currentStage === RequestStage.APPROVED || request.currentStage === RequestStage.CANCELLED || request.currentStage === RequestStage.REJECTED) {
    throw new HttpError(409, "This request is already closed.");
  }
  if (!userCanCancel(user, request)) {
    throw new HttpError(403, "You can only cancel your own request before it has been acted on, or a request assigned to you.");
  }
  if (request.currentStage !== RequestStage.DRAFT) {
    await logDecision(requestId, request.currentStage, "CANCEL", user.id, comment ?? null);
  }
  return prisma.budgetRequest.update({
    where: { id: requestId },
    data: { currentStage: RequestStage.CANCELLED, status: "CANCELLED", assigneeId: null },
  });
}

export async function isForecastCompleteForDepartment(departmentId: string) {
  const rows = await prisma.historicalActuals.findMany({ where: { departmentId } });
  if (rows.length === 0) return false;
  return rows.every((r) => r.forecastCompletedAt !== null);
}




export async function applyBudgetCut(requestId: string, userId: string, cutAmount: number) {
  const request = await prisma.budgetRequest.findUniqueOrThrow({
    where: { id: requestId },
    include: { expenseLineItem: true },
  });
  requireStage(request.currentStage, RequestStage.BUDGET_OFFICER_REVIEW);
  await assertDueDateNotPassed(DueDateStage.BCA_AND_FINALIZATION);
  // SBU uploads are finalized as uploaded: to change amounts, return the template.
  if (request.bulkUploadBatchId && SBU_BATCH_CATEGORIES.includes(request.requestCategory) && cutAmount !== 0) {
    throw new HttpError(400, "SBU Budget uploads take no budget cut - return the template to change its amounts.");
  }
  if (cutAmount < 0 || cutAmount > Math.max(0, request.proposedAmount)) {
    throw new HttpError(400, "Budget cut must be between 0 and the proposed amount.");
  }

  const net = request.proposedAmount - cutAmount;
  // The Departmental Budget Cap (FR-1.4) is a GAE-specific concept, tied to
  // a centralized department's expense line item - the SBU-batch categories
  // (raw Cost Center/GL Account, no catalog line item) have no such cap to
  // check against.
  const isOverBudget = request.expenseLineItem
    ? net > (await computeDepartmentalCap(request.expenseLineItem.ownerDepartmentId, request.fiscalYear)).value
    : false;

  return prisma.budgetRequest.update({
    where: { id: requestId },
    data: {
      budgetCutAmount: cutAmount,
      isOverBudget,
    },
  });
}

export async function returnAtStep5(
  requestId: string,
  userId: string,
  targetStage:
    | Extract<
        RequestStage,
        | "DEPT_HEAD_REVIEW"
        | "CENTRALIZED_L1_REVIEW"
        | "CENTRALIZED_HEAD_REVIEW"
        | "CENTRALIZED_HEAD_2_REVIEW"
        | "BCA_HEAD_REVIEW"
        | "BUDGET_OFFICER_VALIDATION"
        | "SF_VALIDATION"
        | "SF_HEAD_REVIEW"
        | "SBU_HEAD_REVIEW"
        | "BUDGET_OFFICER_ROUTING"
      >
    // Not a chain stage - back to DRAFT, same as the Inbox's own "Return to requestor" (decideRequest's RETURN_REQUESTOR).
    | "REQUESTOR",
  reasonCodeId: string
) {
  const request = await prisma.budgetRequest.findUniqueOrThrow({ where: { id: requestId }, include: { expenseLineItem: true } });
  requireStage(request.currentStage, RequestStage.BUDGET_OFFICER_REVIEW);
  await assertDueDateNotPassed(DueDateStage.BCA_AND_FINALIZATION);

  if (targetStage !== "REQUESTOR") {
    // Only a stage this request's own chain actually uses (e.g. an NPC request
    // can't be returned to Centralized Department Head, which isn't in its chain).
    const chain = chainFor({ ...request, requiresCfoApproval: request.requiresCfoApproval } as any);
    if (!chain.includes(targetStage)) {
      throw new HttpError(400, "That stage isn't part of this request's approval chain.");
    }
  }

  const reason = await prisma.reasonCode.findUniqueOrThrow({ where: { id: reasonCodeId } });
  await logDecision(requestId, request.currentStage, "RETURN", userId, reason.label, targetStage === "REQUESTOR" ? null : targetStage);

  if (targetStage === "REQUESTOR") {
    return prisma.budgetRequest.update({
      where: { id: requestId },
      data: { currentStage: RequestStage.DRAFT, status: "RETURNED", assigneeId: null, reasonCode: reason.label },
    });
  }

  return prisma.budgetRequest.update({
    where: { id: requestId },
    data: { currentStage: targetStage, reasonCode: reason.label, assigneeId: assigneeForStage({ ...request, requiresCfoApproval: request.requiresCfoApproval } as any, targetStage) },
  });
}

// Note 11: "Finalize & Upload" is now one click for every category
// (including NPC, which previously had no SAP-upload step at all) - it logs
// the approval, triggers the mock SAP adapter, and writes one
// FinalizedBudgetLine snapshot, all in the same transaction. That snapshot
// (not this row's own currentStage/status) is what every "approved budget"
// reader elsewhere in the system now queries - see budget_balance.py,
// utilization.py, reports.py in backend-py.
export async function finalizeAtStep5(requestId: string, userId: string) {
  const request = await prisma.budgetRequest.findUniqueOrThrow({
    where: { id: requestId },
    include: { expenseLineItem: true },
  });
  requireStage(request.currentStage, RequestStage.BUDGET_OFFICER_REVIEW);
  await assertDueDateNotPassed(DueDateStage.BCA_AND_FINALIZATION);

  const amount = request.proposedAmount - request.budgetCutAmount;
  // SBU-batch categories (DOE/Commission/Cost of Sales/Depreciation &
  // Amortization/Interest Expense) carry Cost Center/GL Account directly on
  // the request (no catalog line item) - everything else still reads them
  // off the catalog row.
  const glAccount = request.expenseLineItem?.glAccount ?? request.glAccount;
  const costCenter = request.expenseLineItem?.costCenter ?? request.costCenter;
  if (!glAccount || !costCenter) {
    throw new HttpError(500, "Request is missing its GL Account/Cost Center - cannot finalize.");
  }
  // NPC doesn't post to SAP at Finalize & Upload - no SAP Document # for it.
  const result =
    request.requestCategory === "NPC"
      ? null
      : await uploadCostCenterPlanning([
          {
            budgetRequestId: request.id,
            glAccount,
            costCenter,
            fiscalYear: request.fiscalYear,
            monthlyAmounts: request.monthlyAmounts as number[],
          },
        ]);

  return prisma.$transaction(async (tx) => {
    await tx.reviewDecision.create({
      data: { budgetRequestId: requestId, stage: request.currentStage, decision: "APPROVE", decidedById: userId, comment: null },
    });
    const updated = await tx.budgetRequest.update({
      where: { id: requestId },
      data: { currentStage: RequestStage.APPROVED, status: "APPROVED", sapDocumentNumber: result?.documentNumber ?? null },
    });
    await tx.finalizedBudgetLine.create({
      data: {
        budgetRequestId: requestId,
        fiscalYear: request.fiscalYear,
        requestCategory: request.requestCategory,
        sbu: request.sbu,
        npcSbu: request.npcSbu,
        glAccount,
        costCenter,
        amount,
        sapDocumentNumber: result?.documentNumber ?? null,
        finalizedById: userId,
      },
    });
    return updated;
  });
}

// ---- Revenue (spec item 16) ----
// Revenue requests are created as a batch (one BudgetRequest per CC-GL row
// of the uploaded template - see routes/revenueBatches.ts), and every row in
// a batch always shares one currentStage: every mutation below acts on the
// whole batch atomically via updateMany, never on an individual row, so
// sibling rows can never drift apart. Its own 3-stage chain (SBU-role-based,
// no Department Head step) - see the RequestStage enum comment in
// schema.prisma for why this can't reuse the shared BCA_HEAD_REVIEW/
// BUDGET_OFFICER_REVIEW values GAE/DOE/NPC use.
const REVENUE_STAGE_ORDER: RequestStage[] = [
  RequestStage.REVENUE_BU_FINANCE_OFFICER_REVIEW,
  RequestStage.REVENUE_BU_FINANCE_HEAD_REVIEW,
  RequestStage.REVENUE_BUDGET_OFFICER_REVIEW,
  RequestStage.REVENUE_BCA_HEAD_REVIEW,
];

async function revenueBatchRows(batchId: string) {
  const rows = await prisma.budgetRequest.findMany({
    where: { bulkUploadBatchId: batchId },
    include: { expenseLineItem: true },
  });
  if (rows.length === 0) throw new HttpError(404, "Revenue batch not found or has no rows.");
  return rows;
}

function requireUniformStage(rows: { currentStage: RequestStage }[], expected: RequestStage) {
  if (!rows.every((r) => r.currentStage === expected)) {
    throw new HttpError(409, `This batch is at stage ${rows[0].currentStage}, expected ${expected}.`);
  }
}

export async function submitRevenueBatch(batchId: string) {
  const rows = await revenueBatchRows(batchId);
  requireUniformStage(rows, RequestStage.DRAFT);
  await assertDueDateNotPassed(DueDateStage.REQUEST_AND_AUTHORIZATION);

  const totalAmount = rows.reduce((sum, r) => sum + r.proposedAmount, 0);
  if (totalAmount <= 0) {
    throw new HttpError(400, "The uploaded template's total amount must be greater than 0 to submit.");
  }

  // No approving your own upload: the SBU's Finance Officer skips BU Finance
  // Officer Review, its Finance Head skips both BU Finance stages.
  const skips = await sfSelfSkips(rows[0]);
  const firstStage = revenueStageOrder(skips)[0];
  await prisma.budgetRequest.updateMany({
    where: { bulkUploadBatchId: batchId },
    data: { currentStage: firstStage, status: "IN_REVIEW", ...skips },
  });
  return revenueBatchRows(batchId);
}

/**
 * Revenue's stages for this batch, minus the BU Finance stages its requestor
 * skips. The Budget Officer's approval is the final one: BC&A Head Review was
 * removed, and only stays for a batch already waiting there (`keep`), so it
 * can still be approved or returned.
 */
function revenueStageOrder(r: { skipSfValidation: boolean; skipSfHeadReview: boolean }, keep?: RequestStage): RequestStage[] {
  return REVENUE_STAGE_ORDER.filter(
    (s) =>
      s === keep ||
      !(s === RequestStage.REVENUE_BCA_HEAD_REVIEW ||
        (s === RequestStage.REVENUE_BU_FINANCE_OFFICER_REVIEW && r.skipSfValidation) || (s === RequestStage.REVENUE_BU_FINANCE_HEAD_REVIEW && r.skipSfHeadReview))
  );
}

export async function revenueBatchDecision(
  batchId: string,
  stage: (typeof REVENUE_STAGE_ORDER)[number],
  userId: string,
  decision: "APPROVE" | "RETURN",
  comment?: string
) {
  const rows = await revenueBatchRows(batchId);
  requireUniformStage(rows, stage);
  await assertDueDateNotPassed(DueDateStage.BCA_AND_FINALIZATION);

  const order = revenueStageOrder(rows[0], stage);
  const stageIndex = order.indexOf(stage);

  if (decision === "RETURN") {
    if (!comment?.trim()) throw new HttpError(400, "A reason is required to return this batch.");
    const targetStage = stageIndex === 0 ? RequestStage.DRAFT : order[stageIndex - 1];
    await prisma.reviewDecision.createMany({
      data: rows.map((r) => ({ budgetRequestId: r.id, stage, decision: "RETURN" as const, decidedById: userId, comment })),
    });
    await prisma.budgetRequest.updateMany({
      where: { bulkUploadBatchId: batchId },
      data: { currentStage: targetStage, status: targetStage === RequestStage.DRAFT ? "RETURNED" : undefined },
    });
    return revenueBatchRows(batchId);
  }

  const isLastStage = stageIndex === order.length - 1;

  // Note 11: the batch's terminal approval (Budget Officer Review) is
  // Revenue's "one click" finalize & upload - no separate button, since this
  // was already the only terminal action in its chain. Same
  // mock-SAP-adapter-per-line + FinalizedBudgetLine-per-row shape as
  // finalizeAtStep5 above, just batched across every row at once.
  if (isLastStage) {
    const result = await uploadCostCenterPlanning(
      rows.map((r) => ({
        budgetRequestId: r.id,
        glAccount: r.expenseLineItem!.glAccount,
        costCenter: r.expenseLineItem!.costCenter,
        fiscalYear: r.fiscalYear,
        monthlyAmounts: r.monthlyAmounts as number[],
      }))
    );
    await prisma.$transaction(async (tx) => {
      await tx.reviewDecision.createMany({
        data: rows.map((r) => ({ budgetRequestId: r.id, stage, decision: "APPROVE" as const, decidedById: userId, comment: comment ?? null })),
      });
      await tx.budgetRequest.updateMany({
        where: { bulkUploadBatchId: batchId },
        data: { currentStage: RequestStage.APPROVED, status: "APPROVED", sapDocumentNumber: result.documentNumber },
      });
      await tx.finalizedBudgetLine.createMany({
        data: rows.map((r) => ({
          budgetRequestId: r.id,
          fiscalYear: r.fiscalYear,
          requestCategory: r.requestCategory,
          sbu: r.sbu,
          npcSbu: r.npcSbu,
          glAccount: r.expenseLineItem!.glAccount,
          costCenter: r.expenseLineItem!.costCenter,
          amount: r.proposedAmount - r.budgetCutAmount,
          sapDocumentNumber: result.documentNumber,
          finalizedById: userId,
        })),
      });
    });
    return revenueBatchRows(batchId);
  }

  await prisma.reviewDecision.createMany({
    data: rows.map((r) => ({ budgetRequestId: r.id, stage, decision: "APPROVE" as const, decidedById: userId, comment: comment ?? null })),
  });
  await prisma.budgetRequest.updateMany({
    where: { bulkUploadBatchId: batchId },
    data: { currentStage: order[stageIndex + 1] },
  });
  return revenueBatchRows(batchId);
}

export async function cancelRevenueBatch(batchId: string, userId: string) {
  const rows = await revenueBatchRows(batchId);
  if (rows.some((r) => r.createdById !== userId)) {
    throw new HttpError(403, "You can only cancel your own requests.");
  }
  requireUniformStage(rows, RequestStage.DRAFT);

  await prisma.budgetRequest.updateMany({
    where: { bulkUploadBatchId: batchId },
    data: { currentStage: RequestStage.CANCELLED, status: "CANCELLED" },
  });
  return revenueBatchRows(batchId);
}

// The SBU Finance self-approval skips (sfSelfSkips) are worked out when a
// request is submitted, so a request submitted before they existed - or
// before its requestor got their SBU Finance role - still waits at an SBU
// Finance stage its own requestor holds (e.g. the SBU's Finance Head's DOE
// request sitting at SBU Finance Validation, then coming back to them at SBU
// Finance Head Review). This brings waiting requests in line: the skips are
// worked out again from the requestor's current roles (only ever added,
// never taken away), and a request sitting at a stage it now skips moves on
// to the next one, just as if it had been submitted today. No decision is
// logged for the move - nobody reviewed it - so its Status History reads the
// same as a request submitted with the skip. Left alone, like
// rerouteWaitingL1Requests: requests reassigned by hand at that stage, and
// ones returned to it, so the reassignment or return is dealt with.
// Runs at startup and whenever an SBU Finance role is assigned.
export async function skipOwnSbuFinanceStagesForWaiting(): Promise<{ requestsMoved: number; revenueBatchesMoved: number }> {
  const skipsCache = new Map<string, Promise<{ skipSfValidation: boolean; skipSfHeadReview: boolean }>>();
  const skipsFor = (r: Parameters<typeof sfSelfSkips>[0]) => {
    const key = [r.createdById, r.requestCategory, r.sbu, r.npcSbu].join("|");
    if (!skipsCache.has(key)) skipsCache.set(key, sfSelfSkips(r));
    return skipsCache.get(key)!;
  };
  const withSkips = <T extends { skipSfValidation: boolean; skipSfHeadReview: boolean }>(r: T, s: { skipSfValidation: boolean; skipSfHeadReview: boolean }) => ({
    ...r,
    skipSfValidation: r.skipSfValidation || s.skipSfValidation,
    skipSfHeadReview: r.skipSfHeadReview || s.skipSfHeadReview,
  });
  const latestDecision = { orderBy: { timestamp: "desc" as const }, take: 1, select: { decision: true, stage: true, targetStage: true } };

  // DOE, Commission, Cost of Sales, D&A, Interest Expense, NPC: one request each.
  let requestsMoved = 0;
  const requests = await prisma.budgetRequest.findMany({
    where: { status: "IN_REVIEW", requestCategory: { in: [...SBU_BATCH_CATEGORIES, "NPC"] } },
    include: { expenseLineItem: true, reviewDecisions: latestDecision },
  });
  for (const r of requests) {
    const updated = withSkips(r, await skipsFor(r));
    if (updated.skipSfValidation === r.skipSfValidation && updated.skipSfHeadReview === r.skipSfHeadReview) continue;
    const last = r.reviewDecisions[0];
    const handledHere = !!last && ((last.decision === "REASSIGN" && last.stage === r.currentStage) || (last.decision === "RETURN" && last.targetStage === r.currentStage));
    const next = !handledHere && !chainFor(updated).includes(r.currentStage) ? nextStageAfter(updated, r.currentStage) : null;
    await prisma.budgetRequest.update({
      where: { id: r.id },
      data: { skipSfValidation: updated.skipSfValidation, skipSfHeadReview: updated.skipSfHeadReview, ...(next ? moveTo(updated, next) : {}) },
    });
    if (next) requestsMoved++;
  }

  // Revenue: one batch of rows, all at the same stage.
  let revenueBatchesMoved = 0;
  const revenueRows = await prisma.budgetRequest.findMany({
    where: { status: "IN_REVIEW", requestCategory: "REVENUE", bulkUploadBatchId: { not: null } },
    select: { bulkUploadBatchId: true, requestCategory: true, createdById: true, sbu: true, npcSbu: true, currentStage: true, skipSfValidation: true, skipSfHeadReview: true, reviewDecisions: latestDecision },
  });
  const firstRowOfBatch = new Map(revenueRows.map((r) => [r.bulkUploadBatchId!, r]));
  for (const [batchId, r] of firstRowOfBatch) {
    const updated = withSkips(r, await skipsFor(r));
    if (updated.skipSfValidation === r.skipSfValidation && updated.skipSfHeadReview === r.skipSfHeadReview) continue;
    // A Revenue return logs no target stage: it went back one stage from the one it was decided at.
    const last = r.reviewDecisions[0];
    const order = revenueStageOrder(updated, r.currentStage);
    const returnedHere = last?.decision === "RETURN" && order.indexOf(last.stage) > order.indexOf(r.currentStage);
    const next = !returnedHere && !revenueStageOrder(updated).includes(r.currentStage) ? order[order.indexOf(r.currentStage) + 1] : undefined;
    await prisma.budgetRequest.updateMany({
      where: { bulkUploadBatchId: batchId },
      data: { skipSfValidation: updated.skipSfValidation, skipSfHeadReview: updated.skipSfHeadReview, ...(next ? { currentStage: next } : {}) },
    });
    if (next) revenueBatchesMoved++;
  }
  return { requestsMoved, revenueBatchesMoved };
}
