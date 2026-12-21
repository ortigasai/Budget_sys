import { RequestCategory, RequestStage, RoleType, Sbu } from "@prisma/client";
import type { AuthedUser } from "../middleware/auth";
import { isNpcCorporate, isNpcCorporateFinanceReviewer } from "../lib/npcCorporateFinance";
import { prisma } from "../prisma";

// "Budgeting System_Approval Workflow" - the New Request approval chains.
// Column order in that workbook is the stage order:
//   Requestor -> Department Head (dropdown) -> Centralized Department
//   Requestor -> Centralized Department Head -> Budget Officer Validation ->
//   SBU Finance Validation -> SBU Finance Head -> SBU or Division Head
//   (dropdown) -> Budget Officer Validation -> BCA Head -> BCA Head (1M and
//   above) -> CFO -> CEO -> Budget Officer Review and Upload.
// A request's chain is the subset of those stages its category uses.
//
// Per-user revision: Centralized L1 Review's assignee is automatic - the
// specific person named in "Budgeting System_Expense Line Items" column J
// ("Centralized Dept Requestor/Reviewer") for the request's own line item,
// not a department-wide role lookup. A Centralized Department Requestor
// raising a GAE request for their own department has no Department Head to
// pick either, so their own Submit sends it straight into Centralized L1
// Review - which, for many line items, resolves right back to themselves as
// the manual "forward this to my Centralized Department Head" step.

export const BCA_THRESHOLD = 1_000_000;

// DOE, Commission, Cost of Sales, Depreciation & Amortization, and Interest
// Expense are all the same kind of submission (SBU + Company upload
// template, see routes/doeBatches.ts) and share this identical chain per the
// Approval Workflow file's own matrix rows - Automatic/Automatic SF
// Validation/SF Head, Automatic final Review & Upload, no BCA/CFO/CEO stages.
export const SBU_BATCH_CATEGORIES: RequestCategory[] = [
  RequestCategory.DOE,
  RequestCategory.COMMISSION,
  RequestCategory.COST_OF_SALES,
  RequestCategory.DEPRECIATION_AMORTIZATION,
  RequestCategory.INTEREST_EXPENSE,
];

export interface ChainRequest {
  requestCategory: RequestCategory;
  proposedAmount: number;
  requiresCfoApproval: boolean;
  sbu: Sbu | null;
  npcSbu: string | null;
  departmentId: string;
  departmentHeadId: string | null;
  sbuHeadId: string | null;
  centralizedHeadId: string | null;
  // The line item's owning department has a 2nd Centralized Department Head
  // (set at submission) - adds CENTRALIZED_HEAD_2_REVIEW after the first.
  centralizedHead2Review: boolean;
  // SBU-batch categories and NPC: the requestor is the SBU's Finance Officer / Finance
  // Head (set at submission - see sfSelfSkips), so those stages are skipped.
  skipSfValidation: boolean;
  skipSfHeadReview: boolean;
  assigneeId: string | null;
  createdById: string;
  ownDeptInitiated: boolean;
  // Null for the SBU-batch categories (raw Cost Center/GL Account, no
  // catalog line item - see SBU_BATCH_CATEGORIES below). Only ever
  // dereferenced by the GAE-only stages (CENTRALIZED_L1_REVIEW/
  // CENTRALIZED_HEAD_REVIEW), which those categories' chain never includes.
  // isCustom + PENDING_REFINEMENT: an expense that isn't in the standard
  // list yet (older custom-expense GAE requests) - goes to the Budget Officer
  // only. Items added to the list through an approved New Expense Line Item
  // Request are isCustom too but STANDARD, and follow the normal chain.
  // centralizedReviewerId / centralizedHeadId: the Expense Line Items
  // workbook's columns J (Centralized Dept Requestor/Reviewer) and K
  // (Centralized Dept Head) - who CENTRALIZED_L1_REVIEW and
  // CENTRALIZED_HEAD_REVIEW go to.
  expenseLineItem: { ownerDepartmentId: string; centralizedReviewerId: string | null; centralizedHeadId: string | null; isCustom: boolean; status: string } | null;
}

/** A GAE request for an expense that isn't in the standard list. */
export function isCustomGaeRequest(r: Pick<ChainRequest, "requestCategory" | "expenseLineItem">): boolean {
  return r.requestCategory === RequestCategory.GAE && !!r.expenseLineItem?.isCustom && r.expenseLineItem.status === "PENDING_REFINEMENT";
}

// NPC's 8 SBUs -> the 6-value SBU enum SBU Finance roles are scoped by (the
// three Corporate NPC SBUs all belong to the Corporate SBU).
const NPC_SBU_TO_SBU: Record<string, Sbu> = {
  MALLS: Sbu.MALLS,
  OFFICES: Sbu.OFFICES,
  ESTATES: Sbu.ESTATES,
  RESIDENTIAL: Sbu.RESIDENTIAL,
  LEISURE: Sbu.LEISURE,
  CORPORATE_IT: Sbu.CORPORATE,
  CORPORATE_HR: Sbu.CORPORATE,
  CORPORATE_ADMIN: Sbu.CORPORATE,
};

export function requestSbu(r: Pick<ChainRequest, "sbu" | "npcSbu">): Sbu | null {
  if (r.sbu) return r.sbu;
  return r.npcSbu ? NPC_SBU_TO_SBU[r.npcSbu] ?? null : null;
}

/** The requestor is the line item's own Centralized Dept Requestor/Reviewer (column J). */
export function isOwnL1Reviewer(r: Pick<ChainRequest, "createdById" | "expenseLineItem">): boolean {
  return !!r.expenseLineItem?.centralizedReviewerId && r.expenseLineItem.centralizedReviewerId === r.createdById;
}

/**
 * The requestor is the line item's own Centralized Dept Head (column K) -
 * whoever was picked as head on an own-department request - or picked
 * themselves. So a requestor who is both column J and column K skips both
 * centralized reviews. Not when column K is blank (the stage then falls to
 * the department's Centralized Department Head role, whoever holds it).
 */
export function isOwnCentralizedHead(r: Pick<ChainRequest, "createdById" | "centralizedHeadId" | "expenseLineItem">): boolean {
  return r.expenseLineItem?.centralizedHeadId === r.createdById || r.centralizedHeadId === r.createdById;
}

/**
 * The line item's Centralized Dept Requestor/Reviewer (column J) and
 * Centralized Dept Head (column K) are the same person: one review, as the
 * Requestor/Reviewer, covers both - whoever raised the request.
 */
export function sameReviewerAndHead(r: Pick<ChainRequest, "expenseLineItem">): boolean {
  return !!r.expenseLineItem?.centralizedReviewerId && r.expenseLineItem.centralizedReviewerId === r.expenseLineItem.centralizedHeadId;
}

/** The ordered stages after DRAFT for this request (the last is always BUDGET_OFFICER_REVIEW - Finalize & Upload). */
export function chainFor(r: ChainRequest, opts: { keep?: RequestStage } = {}): RequestStage[] {
  const S = RequestStage;
  if (SBU_BATCH_CATEGORIES.includes(r.requestCategory)) {
    // No self-approval: an upload by the SBU's Finance Officer goes straight to
    // the Finance Head, and one by the Finance Head straight to the Budget Officer.
    const chain: RequestStage[] = [];
    if (opts.keep === S.SF_VALIDATION || !r.skipSfValidation) chain.push(S.SF_VALIDATION);
    if (opts.keep === S.SF_HEAD_REVIEW || !r.skipSfHeadReview) chain.push(S.SF_HEAD_REVIEW);
    chain.push(S.BUDGET_OFFICER_REVIEW);
    return chain;
  }
  if (r.requestCategory === RequestCategory.NPC) {
    // Per the revised "Budgeting System_Approval Workflow": Budget Officer
    // validates before SBU Finance, then routes the request on (no BCA, no
    // SBU or Division Head) after SBU Finance Head Review.
    // No self-approval at the SBU Finance stages, same as the SBU uploads above.
    const chain: RequestStage[] = [S.DEPT_HEAD_REVIEW, S.BUDGET_OFFICER_VALIDATION];
    if (opts.keep === S.SF_VALIDATION || !r.skipSfValidation) chain.push(S.SF_VALIDATION);
    if (opts.keep === S.SF_HEAD_REVIEW || !r.skipSfHeadReview) chain.push(S.SF_HEAD_REVIEW);
    chain.push(S.BUDGET_OFFICER_ROUTING, S.BUDGET_OFFICER_REVIEW);
    return chain;
  }
  // An expense that isn't in the standard list has no line item owner,
  // Department Head or centralized department to review it yet - it goes
  // straight to the Budget Officer, who validates it (and assigns its GL-CC)
  // and then finalizes it.
  if (isCustomGaeRequest(r)) {
    return [S.BUDGET_OFFICER_VALIDATION, S.BUDGET_OFFICER_REVIEW];
  }
  // GAE (and anything else on the shared expense chain). No Centralized L1
  // Review stage - a Centralized Department Requestor raising it for their
  // own department has no Department Head to pick either, so their own
  // Submit is what sends it to their Centralized Department Head.
  const chain: RequestStage[] = [];
  if (!r.ownDeptInitiated) chain.push(S.DEPT_HEAD_REVIEW);
  if (r.requiresCfoApproval) chain.push(S.CFO_APPROVAL);
  // Centralized L1 Review is automatic - its assignee is this specific
  // expense line item's own designated Centralized Dept Requestor/Reviewer
  // ("Budgeting System_Expense Line Items" column J), not a department-wide
  // role lookup (see assigneeForStage below). Skipped when that reviewer is
  // the requestor themselves - they'd only be forwarding their own request -
  // so it goes straight to the Centralized Department Head.
  if (opts.keep === S.CENTRALIZED_L1_REVIEW || !isOwnL1Reviewer(r)) chain.push(S.CENTRALIZED_L1_REVIEW);
  // Likewise no self-approval: skipped when the requestor is the Centralized
  // Department Head it would go to, or when that head is also the line item's
  // Centralized Dept Requestor/Reviewer and so reviews it at L1 already.
  if (opts.keep === S.CENTRALIZED_HEAD_REVIEW || !(isOwnCentralizedHead(r) || sameReviewerAndHead(r))) chain.push(S.CENTRALIZED_HEAD_REVIEW);
  // Departments with a 2nd Centralized Department Head (e.g. Tax, Corporate
  // Finance) review twice: their first head, then the 2nd head.
  if (r.centralizedHead2Review) chain.push(S.CENTRALIZED_HEAD_2_REVIEW);
  chain.push(S.BUDGET_OFFICER_VALIDATION);
  // Per the revised "Budgeting System_Approval Workflow": GAE's New Request chain
  // no longer has a BCA Head step at any amount (was: 1,000,000 and above).
  chain.push(S.BUDGET_OFFICER_REVIEW);
  return chain;
}

// A request already sitting at a stage its chain would now skip (e.g.
// reassigned there to someone else, or there before the self-approval skips
// existed) still moves on from it normally.
const keepCurrent = (stage: RequestStage) => ({ keep: stage });

/**
 * SBU Budget Upload Template (Revenue included) and NPC: which SBU Finance
 * stages to skip because the requestor holds that role for the request's SBU -
 * Finance Head skips both, Finance Officer skips SBU Finance Validation only.
 * NPC Corporate's validation belongs to its one named reviewer rather than the
 * Corporate Finance Officers, so there it's that reviewer who skips it.
 */
export async function sfSelfSkips(
  r: Pick<ChainRequest, "createdById" | "requestCategory" | "sbu" | "npcSbu">
): Promise<{ skipSfValidation: boolean; skipSfHeadReview: boolean }> {
  const applies = r.requestCategory === RequestCategory.REVENUE || r.requestCategory === RequestCategory.NPC || SBU_BATCH_CATEGORIES.includes(r.requestCategory);
  const sbu = requestSbu(r);
  if (!applies || !sbu) return { skipSfValidation: false, skipSfHeadReview: false };
  const roles = await prisma.sbuRoleAssignment.findMany({
    where: { userId: r.createdById, sbu, roleType: { in: [RoleType.BU_FINANCE_OFFICER, RoleType.BU_FINANCE_HEAD] } },
    select: { roleType: true },
  });
  const isHead = roles.some((x) => x.roleType === RoleType.BU_FINANCE_HEAD);
  let isOfficer = roles.some((x) => x.roleType === RoleType.BU_FINANCE_OFFICER);
  if (isNpcCorporate(r.requestCategory, sbu)) {
    const requestor = await prisma.user.findUnique({ where: { id: r.createdById }, select: { email: true } });
    isOfficer = !!requestor && isNpcCorporateFinanceReviewer(requestor);
  }
  return { skipSfValidation: isHead || isOfficer, skipSfHeadReview: isHead };
}

export function nextStageAfter(r: ChainRequest, stage: RequestStage): RequestStage | null {
  const chain = chainFor(r, keepCurrent(stage));
  const i = chain.indexOf(stage);
  return i >= 0 && i + 1 < chain.length ? chain[i + 1] : null;
}

/** Previous stage in the chain; null means "back to the requestor" (DRAFT). */
export function previousStageBefore(r: ChainRequest, stage: RequestStage): RequestStage | null {
  const chain = chainFor(r, keepCurrent(stage));
  const i = chain.indexOf(stage);
  return i > 0 ? chain[i - 1] : null;
}

/** Who a stage is assigned to by pick rather than by role (dropdown selections). */
export function assigneeForStage(r: ChainRequest, stage: RequestStage): string | null {
  if (stage === RequestStage.DEPT_HEAD_REVIEW) return r.departmentHeadId;
  if (stage === RequestStage.SBU_HEAD_REVIEW) return r.sbuHeadId;
  // Own-department GAE: the Centralized Department Head review is a manual
  // assignment (the requestor picks the person). Otherwise it's this line
  // item's own Centralized Dept Head (column K), same as L1 uses column J -
  // falling through to the department's Centralized Department Head role in
  // canActOnStage only when column K is blank.
  if (stage === RequestStage.CENTRALIZED_HEAD_REVIEW) return r.centralizedHeadId ?? r.expenseLineItem?.centralizedHeadId ?? null;
  if (stage === RequestStage.CENTRALIZED_L1_REVIEW) return r.expenseLineItem?.centralizedReviewerId ?? null;
  return null;
}

function hasDeptRole(user: AuthedUser, roleType: RoleType, departmentId: string) {
  return user.roles.some((x) => x.roleType === roleType && x.departmentId === departmentId);
}
function hasAnyRole(user: AuthedUser, roleType: RoleType) {
  return user.roles.some((x) => x.roleType === roleType);
}
function hasSbuRole(user: AuthedUser, roleType: RoleType, sbu: Sbu | null) {
  return user.roles.some((x) => x.roleType === roleType && (sbu === null || x.sbu === sbu));
}

/** May this user act (approve / return / reassign / cancel) on the request's CURRENT stage? */
export function canActOnStage(user: AuthedUser, r: ChainRequest, stage: RequestStage): boolean {
  // An explicit assignment (dropdown pick or a manual reassignment) wins over the role rule.
  if (r.assigneeId) return user.id === r.assigneeId;
  const S = RequestStage;
  switch (stage) {
    case S.DEPT_HEAD_REVIEW:
      // Legacy rows created before the Department Head dropdown existed.
      return hasDeptRole(user, RoleType.DEPARTMENT_HEAD, r.departmentId);
    case S.CFO_APPROVAL:
      return hasAnyRole(user, RoleType.CFO);
    case S.CENTRALIZED_L1_REVIEW:
      // Falls back to the department's Centralized Requestor/Reviewer role
      // only when the line item has no column-J reviewer of its own set.
      // (Unreachable for SBU-batch categories - their chain has no
      // CENTRALIZED_L1_REVIEW stage - so expenseLineItem is never null here
      // in practice; the fallback is purely for type safety.)
      return !!r.expenseLineItem && (hasDeptRole(user, RoleType.CENTRALIZED_BUDGET_PREPARER, r.expenseLineItem.ownerDepartmentId) || hasDeptRole(user, RoleType.CENTRALIZED_FIRST_LEVEL_REVIEWER, r.expenseLineItem.ownerDepartmentId));
    case S.CENTRALIZED_HEAD_REVIEW:
      // Requests that reached this stage before column K was used for
      // routing have no assignee - they go to column K now too.
      if (r.expenseLineItem?.centralizedHeadId) return user.id === r.expenseLineItem.centralizedHeadId;
      return !!r.expenseLineItem && hasDeptRole(user, RoleType.CENTRALIZED_DEPARTMENT_HEAD, r.expenseLineItem.ownerDepartmentId);
    case S.CENTRALIZED_HEAD_2_REVIEW:
      return !!r.expenseLineItem && hasDeptRole(user, RoleType.CENTRALIZED_DEPARTMENT_HEAD_2, r.expenseLineItem.ownerDepartmentId);
    case S.SF_VALIDATION:
      // NPC Corporate has its own named reviewer. Otherwise the SBU Finance
      // Reviewer only; the SBU Finance Head acts at SF_HEAD_REVIEW.
      if (isNpcCorporate(r.requestCategory, requestSbu(r))) return isNpcCorporateFinanceReviewer(user);
      return hasSbuRole(user, RoleType.BU_FINANCE_OFFICER, requestSbu(r));
    case S.SF_HEAD_REVIEW:
      return hasSbuRole(user, RoleType.BU_FINANCE_HEAD, requestSbu(r));
    case S.SBU_HEAD_REVIEW:
      return false; // only ever via assigneeId (the dropdown pick)
    case S.BUDGET_OFFICER_VALIDATION:
    case S.BUDGET_OFFICER_ROUTING:
    case S.BUDGET_OFFICER_REVIEW:
      return hasAnyRole(user, RoleType.BUDGET_OFFICER);
    case S.BCA_HEAD_REVIEW:
      return hasAnyRole(user, RoleType.BCA_HEAD);
    default:
      return false;
  }
}

export const ACTIVE_STAGES: RequestStage[] = [
  RequestStage.DEPT_HEAD_REVIEW,
  RequestStage.CFO_APPROVAL,
  RequestStage.CENTRALIZED_L1_REVIEW,
  RequestStage.CENTRALIZED_HEAD_REVIEW,
  RequestStage.CENTRALIZED_HEAD_2_REVIEW,
  RequestStage.SF_VALIDATION,
  RequestStage.SF_HEAD_REVIEW,
  RequestStage.BUDGET_OFFICER_ROUTING,
  RequestStage.SBU_HEAD_REVIEW,
  RequestStage.BUDGET_OFFICER_VALIDATION,
  RequestStage.BCA_HEAD_REVIEW,
  RequestStage.BUDGET_OFFICER_REVIEW,
];
