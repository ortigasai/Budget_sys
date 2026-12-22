import axios from "axios";

export const api = axios.create({ baseURL: "/api" });
// Phase 2 (Budget Utilization Tracking) backend - separate FastAPI service,
// same JWT, different base URL/port. See vite.config.ts's /api2 proxy entry.
export const api2 = axios.create({ baseURL: "/api2" });

// The JWT is persisted to localStorage (not just tracked in-memory) so a
// browser refresh stays logged in on the same page instead of bouncing back
// to the login screen - AuthContext's userId state is lazily initialized
// from AUTH_USER_ID_KEY, and the header below is set synchronously at module
// load (before AuthContext even mounts) so no request racing that first
// render goes out unauthenticated.
export const AUTH_TOKEN_KEY = "authToken";
export const AUTH_USER_ID_KEY = "authUserId";

export function setAuthToken(token: string | null) {
  for (const instance of [api, api2]) {
    if (token) {
      instance.defaults.headers.common["Authorization"] = `Bearer ${token}`;
    } else {
      delete instance.defaults.headers.common["Authorization"];
    }
  }
}

// Restores the header from whatever was persisted last time, immediately on
// import - covers every request fired before AuthProvider's own effects run.
setAuthToken(localStorage.getItem(AUTH_TOKEN_KEY));

// A persisted token can still go stale (12h expiry, or a changed
// JWT_SECRET) - rather than every page silently keep re-sending a token the
// backend now rejects, a 401 from either backend clears the stored session
// and does a hard reload, landing cleanly on the login screen instead of
// leaving the UI stuck mid-render with half-loaded, unauthorized data.
function handleAuthError(error: unknown) {
  if (axios.isAxiosError(error) && error.response?.status === 401 && localStorage.getItem(AUTH_TOKEN_KEY)) {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(AUTH_USER_ID_KEY);
    setAuthToken(null);
    window.location.reload();
  }
  return Promise.reject(error);
}
for (const instance of [api, api2]) {
  instance.interceptors.response.use((response) => response, handleAuthError);
}

// Every "Download Template"/"Export" link in the app hits an authenticated
// /api route, but auth here is a bearer token attached to axios requests
// only (see setAuthToken above) - there's no session cookie, so a plain
// `<a href="/api/...">` navigation carries no Authorization header at all
// and the backend 401s with "Select a demo user first." This fetches the
// file through the same authenticated `api` instance every other call uses,
// then hands the browser a save via a throwaway object URL - the server's
// own Content-Disposition filename is preferred over the caller's fallback.
export async function downloadFile(path: string, fallbackFilename: string) {
  let res;
  try {
    res = await api.get(path, { responseType: "blob" });
  } catch (err) {
    // With responseType "blob" the server's JSON error ({ error: "..." })
    // arrives as a Blob too - read it so callers can show the real reason
    // (e.g. "Your account has no assigned department.") instead of a
    // generic "Failed to download".
    const data = axios.isAxiosError(err) ? err.response?.data : undefined;
    if (data instanceof Blob) {
      try {
        const message = JSON.parse(await data.text())?.error;
        if (typeof message === "string" && message) throw new DownloadError(message);
      } catch (parseErr) {
        if (parseErr instanceof DownloadError) throw parseErr;
      }
    }
    throw err;
  }
  const disposition = res.headers["content-disposition"] as string | undefined;
  const filename = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/)?.[1] ?? fallbackFilename;
  const blobUrl = URL.createObjectURL(res.data as Blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
}

// A download the server refused, carrying its own explanation.
export class DownloadError extends Error {}

// The message to show for a failed downloadFile: the server's reason when it
// gave one, otherwise the caller's generic fallback.
export function downloadErrorMessage(err: unknown, fallback: string) {
  return err instanceof DownloadError ? err.message : fallback;
}

// GET /notifications - approvals of the signed-in user's own requests (see
// backend/src/routes/notifications.ts).
export interface InboxNotification {
  id: string;
  at: string;
  kind: "budget" | "sbu-batch" | "headcount";
  requestCategory: string | null;
  title: string;
  ticket: string | null;
  stage: string;
  nowStage: string;
  final: boolean;
  approvedBy: string;
  comment: string | null;
  amount: number | null;
  lineCount: number | null;
  link: string;
}
export interface InboxNotifications {
  notifications: InboxNotification[];
  seenAt: string | null;
  unreadCount: number;
}

export interface ExportTableColumn {
  header: string;
  numeric?: boolean;
  // Values are fractions (0.25 = 25%).
  percent?: boolean;
  width?: number;
}

// "Export to Excel" for a table already on screen: sends exactly the rows
// shown (after the user's filters and sort) to /export/table, which returns
// them as an .xlsx - see backend/src/routes/exportTable.ts. boldRows /
// headerRows are indexes into rows (total lines; a second table's header).
export async function exportTableToExcel(payload: {
  filename: string;
  sheetName?: string;
  title?: string;
  note?: string;
  columns: ExportTableColumn[];
  rows: (string | number | null)[][];
  boldRows?: number[];
  headerRows?: number[];
  autoFilter?: boolean;
}) {
  const res = await api.post("/export/table", payload, { responseType: "blob" });
  const blobUrl = URL.createObjectURL(res.data as Blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = `${payload.filename}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
}

export interface RoleAssignmentSummary {
  roleType: string;
  // Phase 3's BU_FINANCE_HEAD/BU_HEAD/BU_FINANCE_OFFICER are SBU-scoped
  // rather than department-scoped - department is absent and sbu is set for
  // those, the reverse for every other (department-scoped) role.
  department?: { id: string; name: string };
  sbu?: Sbu;
}

// The User Management workbook's own labels for an NPC-group member's scope -> NPC SBU codes.
export const NPC_GROUP_SCOPE_TO_SBU: Record<string, NpcSbu> = {
  Malls: "MALLS",
  Offices: "OFFICES",
  Estates: "ESTATES",
  Residential: "RESIDENTIAL",
  Leisure: "LEISURE",
  "Corporate - IT": "CORPORATE_IT",
  "Corporate - HR": "CORPORATE_HR",
  "Corporate - Admin": "CORPORATE_ADMIN",
};

export interface DemoUser {
  id: string;
  name: string;
  email: string;
  department: { id: string; name: string; sbu: NpcSbu | null } | null;
  roles: RoleAssignmentSummary[];
  // User Management access groups; access is null when the user belongs to no
  // group (not group-restricted - falls back to role-based visibility).
  groups: { group: string; scope: string }[];
  access: Record<string, boolean> | null;
  isEmployee?: boolean;
}

export interface Department {
  id: string;
  name: string;
  type: "REQUESTING" | "CENTRALIZED";
  // Spec item 13 — which NPC SBU this department belongs to, for scoping
  // Budget Utilization Tracking's NPC view. Null for departments with no SBU
  // affiliation.
  sbu: NpcSbu | null;
}

export interface Company {
  id: string;
  code: string;
  name: string;
  // SAP Requirements integration - admin-editable, maps this company to the
  // real SAP Cost Center funding Manpower's "Run Manpower Budget" pull.
  costCenter: string | null;
}

// SAP Requirements integration - admin-editable, maps this pay component to
// the real SAP GL Account funding Manpower's "Run Manpower Budget" pull.
export interface PayComponent {
  id: string;
  name: string;
  glAccount: string | null;
}

export interface ExtraFieldOption {
  label: string;
  value: number | null;
}

export interface MobilePhonePolicyTier {
  id: string;
  minRank: number;
  maxRank: number;
  budgetLimit: number;
}

// The two admin-editable Budget Code prefix lists (Admin Console > Budget
// Codes) - GAE's Centralized Department abbreviations (import-time fallback
// only) and NPC's Head-per-SBU abbreviations (used by the NPC request form).
export type BudgetCodePrefixKind = "CENTRALIZED_DEPARTMENT" | "NPC_HEAD";
export interface BudgetCodePrefix {
  id: string;
  kind: BudgetCodePrefixKind;
  label: string;
  code: string;
  sortOrder: number;
}

// Phase 3's DOE-stream roles (BU_FINANCE_HEAD/BU_HEAD/BU_FINANCE_OFFICER),
// assigned per-SBU rather than per-department (Admin Console > SBU Roles).
export type SbuRoleType = "BU_FINANCE_HEAD" | "BU_HEAD" | "BU_FINANCE_OFFICER";
export interface SbuRoleAssignment {
  id: string;
  sbu: Sbu;
  roleType: SbuRoleType;
  user: { id: string; name: string };
}

export interface ExtraField {
  label: string;
  required: boolean;
  type: "TEXT" | "NUMBER" | "DROPDOWN";
  options?: ExtraFieldOption[];
  multi?: boolean;
}

// New GAE Request > "This expense isn't in the standard list" - a request to
// add a line item to the standard list (backend routes/newExpenseRequests.ts).
export interface NewExpenseRequest {
  id: string;
  name: string;
  details: string | null;
  department: { id: string; name: string };
  status: "PENDING" | "APPROVED" | "DISAPPROVED";
  decisionNote: string | null;
  decidedAt: string | null;
  expenseLineItemId: string | null;
  createdAt: string;
  requestedBy: { id: string; name: string };
  decidedBy: { id: string; name: string } | null;
}

export interface ExpenseLineItem {
  id: string;
  name: string;
  category: string;
  description: string | null;
  glAccount: string;
  costCenter: string;
  ownerDepartmentId: string;
  ownerDepartment?: Department | null;
  companyId: string | null;
  company?: Company | null;
  requiresMobilePolicy: boolean;
  sampleCharges: string | null;
  spendGridComputation: string | null;
  spendGridFrequency: string | null;
  visibleToDepartmentId: string | null;
  visibleToDepartment?: Department | null;
  // Full "Visible only to" list (empty = everyone); visibleToDepartment above is just the first.
  visibleToDepartments?: { department: { id: string; name: string } }[];
  isCustom: boolean;
  status: "STANDARD" | "PENDING_REFINEMENT";
  extraFieldsConfig: ExtraField[];
  // GAE's pre-computed "CD-YY-Num" Budget Code, imported from the catalog
  // file. Null for legacy/custom rows without one yet.
  budgetCode: string | null;
  // The line item's own Centralized Dept Requestor/Reviewer and Head
  // (workbook columns J and K).
  centralizedReviewerId?: string | null;
  centralizedHeadId?: string | null;
}

export interface Attachment {
  id: string;
  fileName: string;
  storagePath: string;
}

export interface ReviewDecision {
  id: string;
  stage: string;
  decision: "APPROVE" | "REJECT" | "RETURN";
  comment: string | null;
  timestamp: string;
  decidedBy: { name: string };
  // Where a RETURN sent the request - null means the requestor. Only set on
  // RETURN rows (see GET /budget-requests/:id).
  targetStage?: string | null;
  // Names of whoever is pending at targetStage (or just the requestor's name,
  // when targetStage is null). Only present on RETURN rows.
  targetPendingReviewers?: string[];
}

// Notes_8: high-level New Request menu classification, layered on top of
// (not instead of) ExpenseLineItem.category. NPC/REVENUE are reserved for
// when those forms exist (still placeholder tabs today).
export type RequestCategory = "GAE" | "DOE" | "NPC" | "REVENUE" | "COMMISSION" | "COST_OF_SALES" | "DEPRECIATION_AMORTIZATION" | "INTEREST_EXPENSE";
// CORPORATE (Note 11) is a real SBU value now, not just a report-only bucket
// label — used by the Approved Budget report's Corporate tab and SBU role
// assignments. Distinct from the older "Corporate-GAE" report bucket string
// used elsewhere for departments with no SBU mapped at all.
export type Sbu = "RESIDENTIAL" | "MALLS" | "OFFICES" | "ESTATES" | "LEISURE" | "CORPORATE";

// Forecast's GAE/DOE/NPC/Revenue sub-menu classification — a HistoricalActuals
// row whose (glAccount, costCenter) has no entry here defaults to GAE.
export interface ForecastCategoryMapping {
  id: string;
  glAccount: string;
  costCenter: string;
  category: RequestCategory;
}

// SBU lists are shown in alphabetical order everywhere (user direction).
export const SBU_OPTIONS: { value: Sbu; label: string }[] = [
  { value: "CORPORATE", label: "Corporate" },
  { value: "ESTATES", label: "Estates" },
  { value: "LEISURE", label: "Leisure" },
  { value: "MALLS", label: "Malls" },
  { value: "OFFICES", label: "Offices" },
  { value: "RESIDENTIAL", label: "Residential" },
];

// Spec item 12's NPC-specific SBU list — mirrors backend/src/lib/npcSbu.ts.
// Distinct from the 5-value Sbu enum above (DOE's) since NPC also covers 3
// Corporate entries that don't apply to DOE.
export type NpcSbu = "MALLS" | "OFFICES" | "ESTATES" | "RESIDENTIAL" | "LEISURE" | "CORPORATE_IT" | "CORPORATE_HR" | "CORPORATE_ADMIN";
export const NPC_SBU_OPTIONS: { value: NpcSbu; label: string }[] = [
  { value: "CORPORATE_ADMIN", label: "Corporate Admin" },
  { value: "CORPORATE_HR", label: "Corporate HR" },
  { value: "CORPORATE_IT", label: "Corporate IT" },
  { value: "ESTATES", label: "Estates" },
  { value: "LEISURE", label: "Leisure" },
  { value: "MALLS", label: "Malls" },
  { value: "OFFICES", label: "Offices" },
  { value: "RESIDENTIAL", label: "Residential" },
];

// Spec item 12's fixed Location list for NPC requests — mirrors
// backend/src/lib/npcSbu.ts's NPC_LOCATION_OPTIONS.
export type NpcLocation = "OE" | "CC" | "GH" | "CV" | "ES";
export const NPC_LOCATION_OPTIONS: { value: NpcLocation; label: string }[] = [
  { value: "OE", label: "OE" },
  { value: "CC", label: "CC" },
  { value: "GH", label: "GH" },
  { value: "CV", label: "CV" },
  { value: "ES", label: "ES" },
];

// Phase 3 — Budget Transfer & Reallocation (workflow revision). Served by
// the FastAPI backend (backend-py/), reached via the api2 client, same as
// Phase 2's Utilization Tracking.
export type TransferType = "REALLOCATION" | "SUPPLEMENTAL";
export type TransferDecision = "APPROVE" | "REJECT" | "RETURN";
// Still used by Internal Order Requests below (IO_SBU_OPTIONS/
// InternalOrderRequest.classification) - Transfer itself no longer has a
// classification concept after the workflow revision (SBU is chosen
// directly by the requestor instead).
export type TransferClassification = "DOE" | "GAE";

export interface DepartmentHeadOption {
  id: string;
  name: string;
}

// "To"/"From" dropdown options for New Transfer (spec item 11) - the
// admin-maintained Cost Center / GL Account master lists, seeded from the
// "Budgeting System_CC-GL" file's PCCC/COA sheets and editable by the
// Budget Officer in the Admin Console. GET /transfers/cc-gl-options.
export interface CcGlEntry {
  id: number;
  code: string;
  name: string;
}
// Note 11 §5 - which SBU's Dash Flow queue this Cost Center's tickets route
// to (admin-editable, PATCH /transfers/cost-centers/:id/sbu).
export interface CostCenterEntry extends CcGlEntry {
  sbu: Sbu | null;
}
export interface CcGlOptions {
  costCenters: CostCenterEntry[];
  glAccounts: CcGlEntry[];
}

// Spec item 11's fixed 3-value Company list for New Transfer.
export type CompanyCode = "OLC" | "OCC" | "OCLP";
export const COMPANY_OPTIONS: { value: CompanyCode; label: string }[] = [
  { value: "OLC", label: "OLC" },
  { value: "OCC", label: "OCC" },
  { value: "OCLP", label: "OCLP" },
];

// Spec item 9's fixed 8-value SBU list for Internal Order Requests -
// distinct from the admin-configurable NPC_HEAD BudgetCodePrefix list
// (which splits Malls into GH/NonGH and isn't a 1:1 match with this list),
// so it's its own small fixed set, mirrored exactly from
// backend-py/app/routers/internal_orders.py's IO_SBU_INFO. The 5 regional
// entries route DOE, the 3 Corporate ones route GAE.
export type IoSbuCode = "MALLS" | "OFFICES" | "ESTATES" | "RESIDENTIAL" | "LEISURE" | "CORPORATE_IT" | "CORPORATE_HR" | "CORPORATE_ADMIN";
export const IO_SBU_OPTIONS: { value: IoSbuCode; label: string; classification: TransferClassification }[] = [
  { value: "CORPORATE_ADMIN", label: "Corporate Admin", classification: "GAE" },
  { value: "CORPORATE_HR", label: "Corporate HR", classification: "GAE" },
  { value: "CORPORATE_IT", label: "Corporate IT", classification: "GAE" },
  { value: "ESTATES", label: "Estates", classification: "DOE" },
  { value: "LEISURE", label: "Leisure", classification: "DOE" },
  { value: "MALLS", label: "Malls", classification: "DOE" },
  { value: "OFFICES", label: "Offices", classification: "DOE" },
  { value: "RESIDENTIAL", label: "Residential", classification: "DOE" },
];

export interface IoLocation {
  id: number;
  code: string;
  label: string;
  sortOrder: number;
}

export type IoRequestType = "REALLOCATION" | "SUPPLEMENT";
export type IoReallocationSourceType = "NPC_BUDGET" | "IO_BUDGET";

export interface IoReviewDecisionOut {
  id: number;
  stage: string;
  decision: TransferDecision;
  comment: string | null;
  timestamp: string;
  decidedByName: string;
}

export interface InternalOrderRequest {
  id: number;
  requestorId: string;
  requestorName: string;
  departmentId: string;
  departmentName: string;
  fiscalYear: number;
  sbu: IoSbuCode;
  sbuLabel: string;
  classification: TransferClassification;
  routingStream: "BU_FINANCE" | "CORPORATE_FINANCE" | null;
  location: string;
  projectTitle: string;
  projectStart: string;
  projectEnd: string;
  amount: number;
  costCenter: string;
  isBudgeted: boolean;
  npcBudgetCode: string | null;
  requestType: IoRequestType | null;
  reallocationSourceType: IoReallocationSourceType | null;
  reallocationNpcBudgetCode: string | null;
  reallocationIoBudgetCode: string | null;
  currentStage: string;
  status: "DRAFT" | "IN_REVIEW" | "RETURNED" | "REJECTED" | "APPROVED" | "UPLOADED_TO_SAP";
  sapDocumentNumber: string | null;
  createdAt: string;
  updatedAt: string;
  reviewDecisions: IoReviewDecisionOut[];
}

// Phase 1's approved NPC budget codes, offered as a dropdown source for the
// Internal Order Request form (spec item 9). Served by the Node backend
// (BudgetRequest is Node-owned) - GET /budget-requests/approved-npc-codes.
export interface ApprovedNpcCode {
  id: string;
  budgetCode: string;
  npcHeadCode: string | null;
  npcSbu: NpcSbu | null;
  expenseLineItemName: string;
}

export interface TransferReviewDecisionOut {
  id: number;
  stage: string;
  decision: TransferDecision | "REASSIGN";
  comment: string | null;
  timestamp: string;
  decidedByName: string;
}

export interface TransferAttachmentOut {
  id: number;
  fileName: string;
}

export interface TransferBalanceOut {
  budget: number;
  actual: number;
  commitment: number;
  allotted: number;
  available: number;
}

export interface TransferRequest {
  id: number;
  ticketNumber: string;
  requestorId: string;
  requestorName: string;
  departmentId: string;
  departmentName: string;
  assignedDepartmentHeadId: string | null;
  assignedDepartmentHeadName: string | null;
  fiscalYear: number;
  type: TransferType;
  amount: number;
  details: string;
  budgetSourceCostCenter: string | null;
  budgetSourceCostCenterName: string | null;
  budgetSourceGlAccount: string | null;
  budgetSourceGlAccountName: string | null;
  targetCostCenter: string | null;
  targetCostCenterName: string | null;
  targetGlAccount: string | null;
  targetGlAccountName: string | null;
  companyCode: CompanyCode | null;
  sbu: Sbu | null;
  location: string | null;
  stageAssigneeOverrideId: string | null;
  stageAssigneeOverrideName: string | null;
  currentStage: string;
  status: "DRAFT" | "IN_REVIEW" | "RETURNED" | "REJECTED" | "CANCELLED" | "APPROVED" | "UPLOADED_TO_SAP";
  sapDocumentNumber: string | null;
  createdAt: string;
  updatedAt: string;
  reviewDecisions: TransferReviewDecisionOut[];
  attachments: TransferAttachmentOut[];
}

export interface BudgetRequest {
  id: string;
  // A human-readable reference, every category - "TCK-YY-Num" (see
  // backend/src/lib/budgetCode.ts's nextTicketNumber). Null only for requests
  // created before this field existed.
  ticketNumber: string | null;
  // Its number before its upload was put under one Ticket #, if it changed.
  previousTicketNumber?: string | null;
  // GET /budget-requests/:id only: other open requests from the same
  // department + fiscal year for the same line item (or NPC project + SBU) -
  // shown as a "possible duplicate" warning (backend lib/duplicateRequests.ts).
  possibleDuplicates?: {
    id: string;
    ticketNumber: string | null;
    currentStage: string;
    proposedAmount: number;
    createdByName: string;
    createdAt: string;
  }[];
  departmentId: string;
  fiscalYear: number;
  // Null for the SBU-batch categories (DOE/Commission/Cost of Sales/
  // Depreciation & Amortization/Interest Expense) - those carry
  // costCenter/glAccount directly instead (see below), no catalog line item.
  expenseLineItemId: string | null;
  // Only set (and only meaningful) when expenseLineItemId is null.
  costCenter: string | null;
  glAccount: string | null;
  monthlyAmounts: number[];
  proposedAmount: number;
  businessJustification: string;
  otherRequiredFields: Record<string, string>;
  requestCategory: RequestCategory;
  sbu: Sbu | null;
  // NPC's picked BudgetCodePrefix (kind=NPC_HEAD) code, e.g. "JLC". Superseded
  // by npcSbu below for requests created after spec item 12's revision - null
  // for every request except older NPC rows.
  npcHeadCode: string | null;
  // NPC (spec item 12 revision) fields - null for every other category.
  npcSbu: NpcSbu | null;
  npcLocation: NpcLocation | null;
  projectTitle: string | null;
  projectStartDate: string | null;
  projectEndDate: string | null;
  // DOE/NPC's generated "SBU-YY-Num" Budget Code, set once at creation. Null
  // for GAE (read expenseLineItem.budgetCode instead) and Revenue.
  budgetCode: string | null;
  currentStage: string;
  status: string;
  // Approval Workflow: dropdown-picked approvers, and who the current stage is assigned to.
  departmentHeadId: string | null;
  sbuHeadId: string | null;
  centralizedHeadId: string | null;
  assigneeId: string | null;
  // Set by GET /budget-requests/:id and /inbox: may the signed-in user act on the current stage.
  canAct?: boolean;
  // Whether the current user may cancel this request (set by GET /budget-requests/:id).
  canCancel?: boolean;
  // Set by GET /budget-requests/:id and /inbox: where "Proceed"/"Return" would send this
  // request next - null at a terminal/DRAFT stage, or when there's nowhere earlier to return to.
  nextStage?: string | null;
  previousStage?: string | null;
  budgetCutAmount: number;
  isOverBudget: boolean;
  requiresCfoApproval: boolean;
  varianceJustification: string | null;
  reasonCode: string | null;
  sapDocumentNumber: string | null;
  createdAt: string;
  createdById: string;
  department: Department;
  expenseLineItem: (ExpenseLineItem & { ownerDepartment: Department }) | null;
  attachments: Attachment[];
  reviewDecisions: ReviewDecision[];
  createdBy: { name: string; email: string };
  // Names of whoever currently needs to act on this request, resolved
  // server-side from its stage + department (see lib/pendingReviewers.ts).
  // Present on /my-requests and GET /:id responses; empty for terminal stages.
  pendingReviewers?: string[];
  // Names of whoever would pick this request up at its next stage, resolved the
  // same way. Present on /inbox and GET /:id responses, for the "If you proceed,
  // this moves to:" line; empty when there's no next stage (the final stage).
  nextPendingReviewers?: string[];
  // This category's own chain, minus Budget Officer Review - the "Return…"
  // dropdown's own stages on the Budget Finalization & Upload page. Present
  // only on GET /budget-requests/step5-dashboard.
  returnTargets?: string[];
  // Set when this request came from a bulk spreadsheet upload - lets the UI
  // offer "Download source file" (GET /budget-requests/bulk-upload/:id/source-file).
  bulkUploadBatchId: string | null;
  bulkUploadBatch: { id: string; sourceFileRef: string } | null;
  // Only set by GET /budget-requests/:id.
  canDownloadSourceFile?: boolean;
  // An SBU Budget upload reviewed as one template (Inbox, Review History,
  // Budget Finalization): the row stands for all these lines, with their
  // totals. GET /budget-requests/:id sets just the count, of the lines its
  // review actions also move.
  uploadLineIds?: string[];
  uploadLineCount?: number;
}

const SBU_BATCH_CATEGORY_LABELS: Partial<Record<RequestCategory, string>> = {
  DOE: "DOE",
  COMMISSION: "Commission",
  COST_OF_SALES: "Cost of Sales",
  DEPRECIATION_AMORTIZATION: "Depreciation & Amortization",
  INTEREST_EXPENSE: "Interest Expense",
};

// A single place to read "what line is this request against" for any
// BudgetRequest - GAE/NPC/REVENUE always have a catalog expenseLineItem, but
// the SBU-batch categories (DOE/Commission/Cost of Sales/Depreciation &
// Amortization/Interest Expense) carry a raw Cost Center + GL Account pair
// directly instead (see backend's approvalChain.ts SBU_BATCH_CATEGORIES) -
// this picks whichever is present so shared list/detail views don't need
// their own null-check at every callsite.
export function requestLineDisplay(r: Pick<BudgetRequest, "expenseLineItem" | "costCenter" | "glAccount" | "requestCategory" | "budgetCode" | "uploadLineIds">) {
  if (r.expenseLineItem) {
    return {
      name: r.expenseLineItem.name,
      category: r.expenseLineItem.category,
      ownerDepartmentName: r.expenseLineItem.ownerDepartment.name as string | null,
      glCc: `${r.expenseLineItem.glAccount} / ${r.expenseLineItem.costCenter}`,
      budgetCode: r.budgetCode ?? r.expenseLineItem.budgetCode ?? null,
    };
  }
  const glCc = r.glAccount && r.costCenter ? `${r.glAccount} / ${r.costCenter}` : "—";
  const lines = r.uploadLineIds?.length;
  return {
    name: lines ? `Upload Template (${lines.toLocaleString()} CC-GL line${lines === 1 ? "" : "s"})` : r.costCenter && r.glAccount ? `CC ${r.costCenter} / GL ${r.glAccount}` : "—",
    category: SBU_BATCH_CATEGORY_LABELS[r.requestCategory] ?? r.requestCategory,
    ownerDepartmentName: null as string | null,
    glCc,
    budgetCode: r.budgetCode ?? null,
  };
}

// Note 11 §3/§4 - the "Finalize & Upload" snapshot report, shared by the
// Budget-Officer-only Finalized Budget Report and the SBU-scoped Approved
// Budget report (see backend/src/services/finalizedBudgetReportService.ts).
export interface FinalizedBudgetLineOut {
  glAccount: string;
  glAccountName: string | null;
  costCenter: string;
  costCenterName: string | null;
  requestCategory: RequestCategory;
  sbu: Sbu | null;
  npcSbu: NpcSbu | null;
  requestedAmount: number;
  budgetCutAmount: number;
  amount: number;
  lineCount: number;
  budgetCodes: string[];
  ticketNumbers: string[];
}

// One row from GET /budget-requests/finalized-budget-report/group-details -
// the individual requests behind one Finalized Budget Report line.
export interface FinalizedBudgetLineDetail {
  id: string;
  budgetRequestId: string;
  ticketNumber: string | null;
  budgetCode: string | null;
  itemName: string;
  departmentName: string;
  businessJustification: string;
  monthlyAmounts: number[];
  proposedAmount: number;
  budgetCutAmount: number;
  amount: number;
  currentStage: string;
  finalizedAt: string;
  finalizedBy: string;
  requestedBy: string;
  sapDocumentNumber: string | null;
  npcLocation: string | null;
  projectStartDate: string | null;
  projectEndDate: string | null;
}

export interface BoardBudgetCheckOut {
  requestCategory: RequestCategory;
  sbu: Sbu | null;
  // NPC rows are per NPC SBU instead of `sbu`.
  npcSbu: string | null;
  boardApprovedAmount: number;
  totalFinalizedAmount: number;
  variance: number;
}

export interface FinalizedBudgetReport {
  fiscalYear: number;
  lines: FinalizedBudgetLineOut[];
  boardBudgetChecks: BoardBudgetCheckOut[];
}

export interface ApprovedBudgetOut {
  sbu: Sbu;
  fiscalYear: number;
  doe: FinalizedBudgetReport | null;
  revenue: FinalizedBudgetReport | null;
  npc: FinalizedBudgetReport | null;
  gae: FinalizedBudgetReport | null;
}

// Spec item 16 - Revenue's per-CC-GL template upload. One upload creates a
// *batch* of BudgetRequest rows (one per CC-GL) that travel through the
// SBU-role approval chain together - GET /revenue-batches/... always
// returns this batch-shaped summary/detail, never the raw BudgetRequest rows
// individually (see backend/src/routes/revenueBatches.ts).
export interface RevenueBatchRow {
  id: string;
  costCenter: string;
  glAccount: string;
  monthlyAmounts: number[];
  proposedAmount: number;
}

export interface RevenueReviewDecision {
  id: string;
  stage: string;
  decision: "APPROVE" | "RETURN";
  decidedByName: string;
  comment: string | null;
  timestamp: string;
}

export interface RevenueBatchSummary {
  id: string;
  fiscalYear: number;
  sbu: Sbu | null;
  company: { id: string; name: string; code: string } | null;
  sourceFileRef: string;
  boardApprovedAmountAtUpload: number | null;
  // The SBU's Revenue across all its live Company uploads for the year
  // (cancelled/rejected left out), the SBU's current Board-Approved Budget,
  // and the combined total less that budget (0 when they tie up). Null on a
  // cancelled/rejected upload.
  sbuTotalAmount: number | null;
  sbuUploadCount: number;
  boardApprovedAmount: number | null;
  boardVariance: number | null;
  rowCount: number;
  totalAmount: number;
  currentStage: string;
  status: string;
  // Who the current stage is waiting on; empty for a draft or a closed upload.
  pendingReviewers: string[];
  createdAt: string;
}

// Revenue templates (one per Company) may be uploaded even when the SBU's
// combined total doesn't tie up with its Board-Approved Budget; this is the
// warning shown for it.
export function boardTieOutWarning(batch: Pick<RevenueBatchSummary, "boardVariance" | "boardApprovedAmount" | "sbuTotalAmount" | "sbuUploadCount" | "totalAmount" | "fiscalYear" | "sbu">): string | null {
  if (!batch.boardVariance || batch.boardApprovedAmount === null || batch.sbuTotalAmount === null) return null;
  const peso = (n: number) => `₱${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  const sbu = batch.sbu ? SBU_OPTIONS.find((o) => o.value === batch.sbu)?.label ?? batch.sbu : "this SBU";
  const combined =
    batch.sbuUploadCount > 1
      ? `Combined Revenue for ${sbu} across ${batch.sbuUploadCount} company uploads (${peso(batch.sbuTotalAmount)}, this one ${peso(batch.totalAmount)})`
      : `Revenue for ${sbu} (${peso(batch.sbuTotalAmount)}, from this upload only so far)`;
  return `${combined} does not tie up with the ${batch.fiscalYear} Board-Approved Budget for ${sbu} (${peso(batch.boardApprovedAmount)}) — ${peso(Math.abs(batch.boardVariance))} ${batch.boardVariance > 0 ? "over" : "under"}.`;
}

// An SBU template upload's lines (Cost Center + GL Account) that another
// upload already sent for review; null when there are none.
export interface RepeatedUploadLines {
  lines: number;
  sameAmountLines: number;
  uploads: { ticketNumber: string | null; uploadedBy: string; lines: number; amount: number }[];
}

export interface RevenueBatchDetail extends RevenueBatchSummary {
  repeatedLines: RepeatedUploadLines | null;
  uploadedByName: string;
  rows: RevenueBatchRow[];
  reviewDecisions: RevenueReviewDecision[];
}

// The SBU-batch flow (DOE/Commission/Cost of Sales/Depreciation &
// Amortization/Interest Expense - doeBatches.ts's createSbuBatchRouter) -
// same BulkUploadBatch model Revenue's batches use, but each row is a raw
// Cost Center + GL Account pair (no catalog Expense Line Item at all - see
// backend's approvalChain.ts SBU_BATCH_CATEGORIES comment) and, once
// submitted, fans out into that category's normal per-row review chain
// instead of traveling together - so this only ever describes a batch still
// in DRAFT (see doeBatches.ts's own comment).
export interface DoeBatchRow {
  id: string;
  costCenter: string | null;
  glAccount: string | null;
  budgetCode: string | null;
  proposedAmount: number;
  currentStage: string;
}
export interface DoeBatchDetail {
  id: string;
  fiscalYear: number;
  sbu: Sbu | null;
  company: { id: string; name: string; code: string } | null;
  sourceFileRef: string;
  rowCount: number;
  // Rows never submitted: rowCount for a draft, 0 once all are in review.
  unsubmittedCount: number;
  repeatedLines: RepeatedUploadLines | null;
  totalAmount: number;
  currentStage: string;
  status: string;
  createdAt: string;
  validationErrors: { row: number; error: string }[];
  rows: DoeBatchRow[];
}

export interface HeadcountReviewDecision {
  id: string;
  stage: string;
  decision: "APPROVE" | "REJECT" | "RETURN";
  comment: string | null;
  timestamp: string;
  decidedBy: { name: string };
}

// Notes_14: "After the approval of Reggie (Reviewer), the request will
// route to Ronilo (Approver)" — Office 365/Mobile Phone follow-ons are now
// a fixed two-stage chain instead of one flat approve/reject.
export type FollowOnRequestStage = "REVIEWER_REVIEW" | "APPROVER_REVIEW" | "APPROVED" | "REJECTED";

// Notes_11: the Details page shows the auto-generated Office 365/Mobile
// Phone follow-ons alongside the headcount request they came from — this is
// their status as returned nested inside a headcount request's own detail
// fetch (no `additionalHeadcountRequest` back-reference there, unlike the
// top-level Office365AccountRequest/MobilePhoneBudgetRequest below).
export interface HeadcountFollowOnStatus {
  id: string;
  stage: FollowOnRequestStage;
  reviewerDecidedBy: { name: string } | null;
  reviewerComment: string | null;
  reviewerDecidedAt: string | null;
  approverDecidedBy: { name: string } | null;
  approverComment: string | null;
  approverDecidedAt: string | null;
  createdAt: string;
}

// Only present on the /reviewed-by-me endpoints — which of the two stages
// *this* viewer personally decided, synthesized server-side.
export interface FollowOnMyDecision {
  decision: "APPROVE" | "REJECT";
  stage: "REVIEWER_REVIEW" | "APPROVER_REVIEW";
  comment: string | null;
  timestamp: string;
}

export type ManpowerRequestType = "ADDITIONAL" | "REPLACEMENT";
export const MANPOWER_REQUEST_TYPE_LABELS: Record<ManpowerRequestType, string> = {
  ADDITIONAL: "Additional Manpower",
  REPLACEMENT: "Replacement of Resigned Employee",
};

export interface AdditionalHeadcountRequest {
  id: string;
  // Null while the request is a DRAFT; assigned on submit.
  code: string | null;
  // The Department Head / Approver the requester picked; only this user acts
  // at DEPT_HEAD_REVIEW.
  departmentHeadId: string | null;
  departmentHead?: { id: string; name: string; email: string } | null;
  // Additional Manpower (new headcount) or Replacement of a resigned employee.
  requestType: ManpowerRequestType;
  // Only set for a REPLACEMENT.
  resignedEmployeeName: string | null;
  position: string;
  rank: number;
  companyId: string;
  company: Company;
  departmentId: string;
  department: Department;
  estimatedHireDate: string;
  justification: string;
  currentStage: "DRAFT" | "DEPT_HEAD_REVIEW" | "HR_ANALYST_REVIEW" | "HR_HEAD_REVIEW" | "APPROVED" | "RETURNED";
  createdAt: string;
  createdBy: { name: string; email: string };
  reviewDecisions: HeadcountReviewDecision[];
  office365AccountRequest?: HeadcountFollowOnStatus | null;
  mobilePhoneBudgetRequest?: HeadcountFollowOnStatus | null;
  // Only present on /my-requests; empty for terminal stages (see
  // lib/pendingReviewers.ts).
  pendingReviewers?: string[];
}

// Notes_8: "This will reflect on the list of employees for Mobile Phone and
// other sections that need employee list." Real employees and pending
// (not-yet-hired) Additional Headcount Requests share this shape so an
// Employee Name picker can offer both from one list.
export interface EmployeeOption {
  id: string;
  name: string;
  department: string | null;
}

// Notes_8: auto-created once an Additional Headcount Request reaches HR
// Head approval. Notes_14: Reviewer decides first, then Approver.
export interface Office365AccountRequest extends HeadcountFollowOnStatus {
  additionalHeadcountRequest: AdditionalHeadcountRequest;
  myDecision?: FollowOnMyDecision;
}

// Notes_8 (revised): auto-created alongside the Office 365 request.
// Notes_14: same Reviewer-then-Approver chain, Admin Services instead of
// IS & IT.
export interface MobilePhoneBudgetRequest extends HeadcountFollowOnStatus {
  additionalHeadcountRequest: AdditionalHeadcountRequest;
  myDecision?: FollowOnMyDecision;
}

// Phase 4 — Budget Report & Analysis (Functional Spec §6, FR-4.1-4.8; Note
// 12's dashboard redesign). Served by the FastAPI backend (backend-py/),
// reached via the api2 client, same as Phase 2/3.
export type ReportPeriod = "ANNUAL" | "Q1" | "Q2" | "Q3" | "Q4" | "MONTHLY" | "YTD";

// Note 12 - "Financial Scope": Operating Expense (GAE+DOE combined),
// Revenue, Non-Project Capex - a new grouping distinct from every other
// category concept in this app (Expense Category, SBU).
export type FinancialScope = "GAE" | "DOE" | "COMMISSION" | "DA" | "INTEREST" | "REVENUE_COS" | "NPC";
export const FINANCIAL_SCOPE_OPTIONS: { value: FinancialScope; label: string }[] = [
  { value: "GAE", label: "Operating Expense - GAE" },
];

export interface ReportLineItem {
  id: string;
  name: string;
  budgetCurrent: number;
  actualCurrent: number;
  forecastCurrent: number | null;
  variance: number;
  variancePct: number | null;
}

export interface ReportRow {
  expenseGroup: string;
  financialScope: FinancialScope | "";
  budgetCurrent: number;
  actualCurrent: number;
  forecastCurrent: number | null;
  budgetPrior: number;
  actualPrior: number;
  variance: number; // Budget vs Actual
  variancePct: number | null;
  varianceBudgetForecast: number | null;
  varianceActualForecast: number | null;
  noteCount: number;
  lineItems: ReportLineItem[];
}

export interface ReportSummary {
  fiscalYear: number;
  priorFiscalYear: number;
  period: ReportPeriod;
  // Spec item 15 - "current YTD reporting period": the latest month (1-12)
  // any Actuals data exists for in fiscalYear, computed live from the data
  // rather than reused from Forecast's own as-of-month config.
  latestActualMonth: number | null;
  rows: ReportRow[];
  totals: ReportRow;
}

export interface ReportFilterOptions {
  costCenters: { code: string; name: string }[];
  glAccounts: { code: string; name: string }[];
  expenseGroups: string[];
  // Spec item 15 - fixed 5-value report-only SBU list (Malls/Offices/
  // Estates/Residential/Corporate-GAE), always returned as this same list -
  // included in the API response (not hardcoded twice) so the frontend and
  // backend never drift.
  sbus: string[];
  financialScopes: FinancialScope[];
}

export interface ReportTrendPoint {
  fiscalYear: number;
  budget: number;
  actual: number;
}

// Note 12 - Comparison Chart data (Monthly/Quarterly buckets). Rendered as
// two stacked panels (bars on budget/actual, a line below on variancePct)
// rather than one dual-axis chart - see ComparisonChart.tsx.
export interface ReportSeriesPoint {
  period: string;
  budget: number;
  actual: number;
  forecast: number | null;
  variancePct: number | null;
}

// Note 12 revision - "Monthly Comparison"/"Quarterly Comparison" Primary
// Comparison modes: the full Expense Category x period grid (Budget vs
// Actual + variance $/%), not a company-wide total.
export interface PeriodGridCell {
  budget: number;
  actual: number;
  variance: number;
  variancePct: number | null;
}

export interface PeriodGridRow {
  expenseGroup: string;
  financialScope: FinancialScope | "";
  cells: PeriodGridCell[];
  total: PeriodGridCell;
}

export interface PeriodGridResult {
  periods: string[];
  rows: PeriodGridRow[];
  totals: PeriodGridRow;
}

export interface ReportNote {
  id: number;
  fiscalYear: number;
  expenseGroup: string;
  month: number | null;
  text: string;
  authorName: string;
  createdAt: string;
}

export interface ReportAccessGrant {
  id: number;
  userId: string;
  userName: string;
  userEmail: string;
  createdAt: string;
}

export interface ReportPeriodLock {
  id: number;
  fiscalYear: number;
  month: number;
  lockedByName: string;
  lockedAt: string;
}
