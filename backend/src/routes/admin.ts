import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import { BudgetCodePrefixKind, RequestCategory, RoleType, Sbu } from "@prisma/client";
import { prisma } from "../prisma";
import { asyncHandler } from "../asyncHandler";
import { requireAuth, requireRole, requireRoleOrAccess } from "../middleware/auth";
import { HttpError } from "../httpError";
import { listRetiredItemsInUse, moveRetiredItemRequests, overrideExpenseLineItemsFromUpload } from "../services/expenseLineItemService";
import { parseForecastTemplate, syncHistoricalActualsFromSap } from "../services/historicalActualsService";
import { applyEmployeeImport, parseEmployeesBuffer, testPasswordHash } from "../lib/employeeImport";
import { CORE_CENTRALIZED_DEPARTMENT_NAMES } from "../lib/coreDepartments";
import { getFiscalCycle } from "../lib/fiscalCycle";
import { cdDepartmentIdsForUser } from "../lib/forecastDepartments";
import { finalizationViewScope, inFinalizationScope } from "../lib/groupScope";
import { NPC_SBU_VALUES } from "../lib/npcSbu";
import { getSyncStatus, startBackgroundSync } from "../lib/backgroundSync";
import { ACCESS_GROUPS, ACCESS_MATRIX, getEffectiveMatrix, invalidateAccessMatrix } from "../lib/accessControl";
import { FEATURE_TOGGLE_KEYS, FEATURE_TOGGLES } from "../lib/featureToggles";
import { skipOwnSbuFinanceStagesForWaiting } from "../services/workflowService";

export const adminRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

adminRouter.use(requireAuth);

// ---- Departments (read-only reference data, any authenticated user) ----
adminRouter.get(
  "/departments",
  asyncHandler(async (_req, res) => {
    const departments = await prisma.department.findMany({ orderBy: { name: "asc" } });
    res.json(departments);
  })
);

// Spec item 13: assigns a Department to one of NPC's 8 SBUs, so Budget
// Utilization Tracking's NPC view can scope a user's visibility by their own
// department's SBU (see backend-py's routers/utilization.py).
const departmentSbuSchema = z.object({ sbu: z.enum(NPC_SBU_VALUES).nullable() });

adminRouter.patch(
  "/departments/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { sbu } = departmentSbuSchema.parse(req.body);
    const updated = await prisma.department.update({ where: { id: req.params.id }, data: { sbu } });
    res.json(updated);
  })
);

// ---- Companies (read-only reference data, any authenticated user) ----
adminRouter.get(
  "/companies",
  asyncHandler(async (_req, res) => {
    const companies = await prisma.company.findMany({ orderBy: { name: "asc" } });
    res.json(companies);
  })
);

// SAP Requirements integration - Manpower's admin-configurable Company ->
// Cost Center / Pay Component -> GL Account mapping (see
// manpowerService.ts's runManpowerRecompute, which pulls real KSSB V1
// actuals for any (payComponent, company) pair with both set).
const companyCostCenterSchema = z.object({ costCenter: z.string().trim().min(1).nullable() });

adminRouter.patch(
  "/companies/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { costCenter } = companyCostCenterSchema.parse(req.body);
    const updated = await prisma.company.update({ where: { id: req.params.id }, data: { costCenter } });
    res.json(updated);
  })
);

adminRouter.get(
  "/pay-components",
  asyncHandler(async (_req, res) => {
    const payComponents = await prisma.payComponent.findMany({ orderBy: { sortOrder: "asc" } });
    res.json(payComponents);
  })
);

const payComponentGlAccountSchema = z.object({ glAccount: z.string().trim().min(1).nullable() });

adminRouter.patch(
  "/pay-components/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { glAccount } = payComponentGlAccountSchema.parse(req.body);
    const updated = await prisma.payComponent.update({ where: { id: req.params.id }, data: { glAccount } });
    res.json(updated);
  })
);

// Notes_7: the curated "real" centralized departments (see
// lib/coreDepartments.ts) — gates the Home dashboard's Cap & Pool cards and
// the sidebar's Forecast link, as distinct from the ~65 CENTRALIZED
// Department rows that exist just for employee/role tracking.
adminRouter.get(
  "/core-departments",
  asyncHandler(async (_req, res) => {
    const departments = await prisma.department.findMany({
      where: { name: { in: CORE_CENTRALIZED_DEPARTMENT_NAMES } },
      orderBy: { name: "asc" },
    });
    res.json(departments);
  })
);

// ---- Positions (read-only reference data, from Employee List column I) -
// Notes_6: backs the Additional Headcount Request form's Position dropdown.
adminRouter.get(
  "/positions",
  asyncHandler(async (_req, res) => {
    const positions = await prisma.position.findMany({ orderBy: { title: "asc" } });
    res.json(positions);
  })
);

// Notes_7: "Upload Employee List to update the list of employees to choose
// from and their corresponding departments" - re-runs the same import the
// seed script uses, from an uploaded file instead of the fixed source file.
// Matches by employeeIdNumber, so existing users keep their email/login;
// only name/department/positions refresh. New department names (column J)
// not already in the system are created rather than force-mapped onto the
// existing curated department list.
adminRouter.post(
  "/employees/upload",
  requireRole(RoleType.BUDGET_OFFICER),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, "No file uploaded.");
    const employees = await parseEmployeesBuffer(req.file.buffer);
    if (employees.length === 0) throw new HttpError(400, "No valid employee rows found in the uploaded file.");
    const result = await applyEmployeeImport(prisma, employees);
    res.json(result);
  })
);

// ---- Fiscal cycle: which month the 2026 cycle is "as of" (Forecast's own
// control), plus the Target Calendar Year + open/close gate (FR-1.15 #2,
// Budget Cycle admin tab). One singleton row, one route - callers send
// whichever fields they own; unset fields keep their current value (or the
// schema default on first-ever create). Closing cycleOpen blocks new budget
// requests via assertCycleOpen() in workflowService.ts.
adminRouter.get(
  "/fiscal-cycle",
  asyncHandler(async (_req, res) => {
    const config = await prisma.fiscalCycleConfig.findUnique({ where: { id: "singleton" } });
    res.json(config ?? { asOfMonth2026: 9, npcAsOfMonth2026: 9, targetCalendarYear: 2027, cycleOpen: true });
  })
);

const fiscalCycleUpdateSchema = z.object({
  asOfMonth2026: z.number().int().min(1).max(12).optional(),
  // Independent of asOfMonth2026 above - NPC Forecast's own cutoff, so a
  // Budget Officer changing one doesn't move the other.
  npcAsOfMonth2026: z.number().int().min(1).max(12).optional(),
  targetCalendarYear: z.number().int().min(2000).max(2100).optional(),
  cycleOpen: z.boolean().optional(),
});

adminRouter.put(
  "/fiscal-cycle",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const fields = fiscalCycleUpdateSchema.parse(req.body);
    const updated = await prisma.fiscalCycleConfig.upsert({
      where: { id: "singleton" },
      update: { ...fields, updatedBy: req.user!.id },
      create: {
        id: "singleton",
        asOfMonth2026: fields.asOfMonth2026 ?? 9,
        npcAsOfMonth2026: fields.npcAsOfMonth2026 ?? 9,
        targetCalendarYear: fields.targetCalendarYear ?? 2027,
        cycleOpen: fields.cycleOpen ?? true,
        updatedBy: req.user!.id,
      },
    });
    res.json(updated);
  })
);

// ---- Mobile phone policy tiers (notes item 7) ----
adminRouter.get(
  "/mobile-policy-tiers",
  asyncHandler(async (_req, res) => {
    const tiers = await prisma.mobilePhonePolicyTier.findMany({ orderBy: { minRank: "asc" } });
    res.json(tiers);
  })
);

const mobilePolicyTierSchema = z.object({
  minRank: z.number().int(),
  maxRank: z.number().int(),
  budgetLimit: z.number().min(0),
});

adminRouter.post(
  "/mobile-policy-tiers",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = mobilePolicyTierSchema.parse(req.body);
    const created = await prisma.mobilePhonePolicyTier.create({ data: body });
    res.status(201).json(created);
  })
);

adminRouter.patch(
  "/mobile-policy-tiers/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = mobilePolicyTierSchema.partial().parse(req.body);
    const updated = await prisma.mobilePhonePolicyTier.update({ where: { id: req.params.id }, data: body });
    res.json(updated);
  })
);

adminRouter.delete(
  "/mobile-policy-tiers/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.mobilePhonePolicyTier.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

// ---- Budget Code prefixes: GAE's Centralized Department abbreviations
// (kind=CENTRALIZED_DEPARTMENT, import-time fallback only) and NPC's
// Head-per-SBU abbreviations (kind=NPC_HEAD, used by the NPC request form's
// Head picker and validated server-side at request creation). Read is public
// to any authenticated user (the NPC form needs NPC_HEAD options); writes are
// Budget-Officer-only, same as every other admin config list.
adminRouter.get(
  "/budget-code-prefixes",
  asyncHandler(async (req, res) => {
    const kind = req.query.kind as BudgetCodePrefixKind | undefined;
    const prefixes = await prisma.budgetCodePrefix.findMany({
      where: kind ? { kind } : undefined,
      orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { label: "asc" }],
    });
    res.json(prefixes);
  })
);

const budgetCodePrefixSchema = z.object({
  kind: z.nativeEnum(BudgetCodePrefixKind),
  label: z.string().min(1),
  code: z.string().min(1),
  sortOrder: z.number().int().optional(),
});

adminRouter.post(
  "/budget-code-prefixes",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = budgetCodePrefixSchema.parse(req.body);
    const created = await prisma.budgetCodePrefix.create({ data: body });
    res.status(201).json(created);
  })
);

adminRouter.patch(
  "/budget-code-prefixes/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = budgetCodePrefixSchema.partial().parse(req.body);
    const updated = await prisma.budgetCodePrefix.update({ where: { id: req.params.id }, data: body });
    res.json(updated);
  })
);

adminRouter.delete(
  "/budget-code-prefixes/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.budgetCodePrefix.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

// Forecast's GAE/DOE/NPC/Revenue sub-menu classification. A HistoricalActuals
// row whose (glAccount, costCenter) has no entry here defaults to GAE — see
// historicalActualsService.ts.
adminRouter.get(
  "/forecast-category-mappings",
  asyncHandler(async (_req, res) => {
    const mappings = await prisma.forecastCategoryMapping.findMany({ orderBy: [{ category: "asc" }, { glAccount: "asc" }] });
    res.json(mappings);
  })
);

const forecastCategoryMappingSchema = z.object({
  glAccount: z.string().min(1),
  costCenter: z.string().min(1),
  category: z.nativeEnum(RequestCategory),
});

adminRouter.post(
  "/forecast-category-mappings",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = forecastCategoryMappingSchema.parse(req.body);
    const created = await prisma.forecastCategoryMapping.create({ data: body });
    res.status(201).json(created);
  })
);

adminRouter.patch(
  "/forecast-category-mappings/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = forecastCategoryMappingSchema.partial().parse(req.body);
    const updated = await prisma.forecastCategoryMapping.update({ where: { id: req.params.id }, data: body });
    res.json(updated);
  })
);

adminRouter.delete(
  "/forecast-category-mappings/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.forecastCategoryMapping.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

// Phase 3's DOE-stream roles (BU_FINANCE_HEAD/BU_HEAD/BU_FINANCE_OFFICER) are
// assigned per-SBU rather than per-Department - see SbuRoleAssignment in
// schema.prisma. Mirrors the /role-assignments routes below exactly.
const SBU_ROLE_TYPES = [RoleType.BU_FINANCE_HEAD, RoleType.BU_HEAD, RoleType.BU_FINANCE_OFFICER] as const;

adminRouter.get(
  "/sbu-role-assignments",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const sbu = req.query.sbu as Sbu | undefined;
    const assignments = await prisma.sbuRoleAssignment.findMany({
      where: sbu ? { sbu } : undefined,
      include: { user: true },
      orderBy: [{ sbu: "asc" }, { roleType: "asc" }],
    });
    res.json(assignments);
  })
);

const sbuRoleAssignmentSchema = z.object({
  sbu: z.nativeEnum(Sbu),
  roleType: z.enum(SBU_ROLE_TYPES),
  userId: z.string().min(1),
});

adminRouter.post(
  "/sbu-role-assignments",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = sbuRoleAssignmentSchema.parse(req.body);
    const created = await prisma.sbuRoleAssignment.create({
      data: { ...body, assignedById: req.user!.id },
      include: { user: true },
    });
    // Their own waiting requests at that SBU's Finance stages move on.
    await skipOwnSbuFinanceStagesForWaiting().catch((err) => console.error("[sbu-finance] waiting-request skip check failed:", err));
    res.status(201).json(created);
  })
);

adminRouter.delete(
  "/sbu-role-assignments/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.sbuRoleAssignment.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

// Notes_6: Role Assignments tab's new "Email address" field - lets the
// Budget Officer correct a user's login email (e.g. the auto-generated
// first.last@ortigas.com.ph placeholder from the Employee List import)
// before assigning them a role.
// Also sets the person's own (home) department - used by the Admin Console's
// "no department assigned" notice for accounts made on first Microsoft
// sign-in or from an access request without one.
const updateUserSchema = z
  .object({ email: z.string().email().optional(), departmentId: z.string().min(1).optional() })
  .refine((b) => b.email !== undefined || b.departmentId !== undefined, { message: "Nothing to update." });
adminRouter.patch(
  "/users/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { email, departmentId } = updateUserSchema.parse(req.body);
    if (departmentId && !(await prisma.department.findUnique({ where: { id: departmentId }, select: { id: true } }))) {
      throw new HttpError(400, "That department doesn't exist.");
    }
    try {
      const updated = await prisma.user.update({
        where: { id: req.params.id },
        data: { ...(email !== undefined && { email: email.trim().toLowerCase() }), ...(departmentId && { departmentId }) },
      });
      res.json(updated);
    } catch (err: any) {
      if (err.code === "P2002") throw new HttpError(409, "Another user already has that email address.");
      throw err;
    }
  })
);

// ---- Role assignments (Budget Officer only) ----
adminRouter.get(
  "/role-assignments",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const departmentId = req.query.departmentId as string | undefined;
    const roles = await prisma.roleAssignment.findMany({
      where: departmentId ? { departmentId } : undefined,
      include: { department: true, user: true },
      orderBy: { createdAt: "desc" },
    });
    res.json(roles);
  })
);

const roleAssignmentSchema = z.object({
  departmentId: z.string(),
  roleType: z.nativeEnum(RoleType),
  userId: z.string(),
});

adminRouter.post(
  "/role-assignments",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = roleAssignmentSchema.parse(req.body);
    const created = await prisma.roleAssignment.create({
      data: { ...body, assignedById: req.user!.id },
    });
    res.status(201).json(created);
  })
);

adminRouter.delete(
  "/role-assignments/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.roleAssignment.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

// ---- Expense line items ----
// `q` does a case-insensitive substring match against name (server-side
// backstop for SearchableSelect, which otherwise filters client-side against
// the already-fetched ~230-row catalog).
// `requesterDepartmentId` is the Notes_7 visibility filter: pass the current
// user's own department id (as the Standard Request picker does) to only
// get back rows with no visibility restriction, or restricted to that exact
// department. Omit it (as the Admin Console's catalog table does) to see
// every row regardless of restriction — a management view, not the picker.
// The Budget department is exempt from the restriction — Budget Officers see
// every expense line item regardless of its `visibleToDepartmentId`.
adminRouter.get(
  "/expense-line-items",
  asyncHandler(async (req, res) => {
    const status = (req.query.status as string | undefined) ?? "STANDARD";
    const category = req.query.category as string | undefined;
    const q = req.query.q as string | undefined;
    const requesterDepartmentId = req.query.requesterDepartmentId as string | undefined;
    const requesterDepartment = requesterDepartmentId
      ? await prisma.department.findUnique({ where: { id: requesterDepartmentId } })
      : null;
    // Budget and Budget, Controls & Analysis (BCA) see every expense item.
    const applyVisibilityFilter = !!requesterDepartmentId && requesterDepartment?.name !== "Budget" && requesterDepartment?.name !== "Budget, Controls & Analysis";
    // Same rule as the upload template (lib/expenseRequestTemplate.ts): a
    // centralized department always sees every line item it owns, and so
    // does a CD member of it whose account sits in another department.
    const ownerDepartmentIds = applyVisibilityFilter
      ? [requesterDepartmentId!, ...(requesterDepartmentId === req.user!.departmentId ? await cdDepartmentIdsForUser(req.user!.id) : [])]
      : [];
    const items = await prisma.expenseLineItem.findMany({
      where: {
        status: status as any,
        ...(category ? { category } : {}),
        ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
        ...(applyVisibilityFilter
          ? {
              OR: [
                { visibleToDepartments: { none: {} } },
                { visibleToDepartments: { some: { departmentId: { in: ownerDepartmentIds } } } },
                { ownerDepartmentId: { in: ownerDepartmentIds } },
              ],
            }
          : {}),
      },
      include: { company: true, ownerDepartment: true, visibleToDepartment: true, visibleToDepartments: { include: { department: { select: { id: true, name: true } } } } },
      orderBy: [{ category: "asc" }, { name: "asc" }],
    });
    res.json(items);
  })
);

adminRouter.get(
  "/expense-line-items/categories",
  asyncHandler(async (_req, res) => {
    const items = await prisma.expenseLineItem.findMany({
      where: { status: "STANDARD" },
      select: { category: true },
      distinct: ["category"],
      orderBy: { category: "asc" },
    });
    res.json(items.map((i) => i.category));
  })
);

const extraFieldOptionSchema = z.object({ label: z.string(), value: z.number().nullable() });
const extraFieldSchema = z.object({
  label: z.string(),
  required: z.boolean(),
  type: z.enum(["TEXT", "NUMBER", "DROPDOWN"]),
  options: z.array(extraFieldOptionSchema).optional(),
});

const expenseLineItemSchema = z.object({
  name: z.string().min(1),
  category: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  glAccount: z.string().min(1),
  costCenter: z.string().min(1),
  ownerDepartmentId: z.string(),
  companyId: z.string().nullable().optional(),
  requiresMobilePolicy: z.boolean().optional(),
  sampleCharges: z.string().nullable().optional(),
  spendGridComputation: z.string().nullable().optional(),
  spendGridFrequency: z.string().nullable().optional(),
  visibleToDepartmentId: z.string().nullable().optional(),
  extraFieldsConfig: z.array(extraFieldSchema).optional(),
});

adminRouter.post(
  "/expense-line-items",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = expenseLineItemSchema.parse(req.body);
    const created = await prisma.expenseLineItem.create({
      data: {
        ...body,
        managedBy: req.user!.id,
        ...(body.visibleToDepartmentId ? { visibleToDepartments: { create: [{ departmentId: body.visibleToDepartmentId }] } } : {}),
      },
    });
    res.status(201).json(created);
  })
);

adminRouter.patch(
  "/expense-line-items/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = expenseLineItemSchema.partial().parse(req.body);
    const updated = await prisma.expenseLineItem.update({
      where: { id: req.params.id },
      data: {
        ...body,
        // Setting the single "visible to" department replaces the whole list.
        ...(body.visibleToDepartmentId !== undefined
          ? { visibleToDepartments: { deleteMany: {}, ...(body.visibleToDepartmentId ? { create: [{ departmentId: body.visibleToDepartmentId }] } : {}) } }
          : {}),
      },
    });
    res.json(updated);
  })
);

// "Upload Template" (override mode): the uploaded file becomes the new
// source of truth for the STANDARD catalog — rows in the file are
// created/updated, existing rows not in the file are removed (unless an
// existing request references them, in which case they're kept and
// reported back rather than breaking that request's foreign key).
adminRouter.post(
  "/expense-line-items/template-upload",
  requireRole(RoleType.BUDGET_OFFICER),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, "No file uploaded.");
    const result = await overrideExpenseLineItemsFromUpload(req.file.buffer, req.user!.id);
    if (result.ok) {
      await prisma.expenseLineItemCatalogUpload.create({
        data: { uploadedById: req.user!.id, fileName: req.file.originalname, created: result.created, updated: result.updated, removed: result.removed },
      });
    }
    res.status(result.ok ? 200 : 400).json(result);
  })
);

adminRouter.get(
  "/expense-line-items/last-upload",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    const last = await prisma.expenseLineItemCatalogUpload.findFirst({
      orderBy: { createdAt: "desc" },
      include: { uploadedBy: { select: { name: true } } },
    });
    res.json(last ? { uploadedAt: last.createdAt, uploadedBy: last.uploadedBy.name, fileName: last.fileName, created: last.created, updated: last.updated, removed: last.removed } : null);
  })
);

adminRouter.delete(
  "/expense-line-items/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const requestCount = await prisma.budgetRequest.count({ where: { expenseLineItemId: req.params.id } });
    const forecastCount = await prisma.historicalActuals.count({ where: { expenseLineItemId: req.params.id } });
    if (requestCount > 0 || forecastCount > 0) {
      // Can't be deleted while requests (or forecast rows) point at it - take
      // it off the standard list instead; its requests can then be moved to
      // a replacement under "Retired line items still used by requests".
      await prisma.expenseLineItem.update({ where: { id: req.params.id }, data: { status: "RETIRED" } });
      res.json({ retired: true, requestCount });
      return;
    }
    await prisma.expenseLineItem.delete({ where: { id: req.params.id } });
    res.status(204).end();
  })
);

adminRouter.get(
  "/expense-line-items/retired-in-use",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    res.json(await listRetiredItemsInUse());
  })
);

adminRouter.post(
  "/expense-line-items/:id/move-requests",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { targetId } = z.object({ targetId: z.string().min(1, "Pick the replacement line item.") }).parse(req.body);
    res.json(await moveRetiredItemRequests(req.params.id, targetId));
  })
);

// Custom/unlisted expense submissions awaiting Budget Officer refinement
// (FR-1.14) - GAE only. NPC projects and Revenue lines are also stored as
// custom line items awaiting refinement, but those categories have no
// standardized names yet, so they aren't listed here.
adminRouter.get(
  "/expense-line-items/pending-refinement",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    const items = await prisma.expenseLineItem.findMany({
      where: {
        status: "PENDING_REFINEMENT",
        category: { notIn: ["Non-Project Capex", "Revenue"] },
        NOT: { budgetRequests: { some: { requestCategory: { not: RequestCategory.GAE } } } },
      },
      orderBy: { createdAt: "asc" },
    });
    res.json(items);
  })
);

const refineSchema = z.object({
  name: z.string().min(1),
  glAccount: z.string().min(1),
  costCenter: z.string().min(1),
});

adminRouter.post(
  "/expense-line-items/:id/refine",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = refineSchema.parse(req.body);
    const updated = await prisma.expenseLineItem.update({
      where: { id: req.params.id },
      data: { ...body, status: "STANDARD" },
    });
    res.json(updated);
  })
);

// ---- Growth rate: default (Budget Officer) + department overrides (BC&A Head) ----
adminRouter.get(
  "/growth-rate",
  asyncHandler(async (_req, res) => {
    const [config, overrides] = await Promise.all([
      prisma.growthRateConfig.findUnique({ where: { id: "singleton" } }),
      prisma.growthRateOverride.findMany({ include: { department: true } }),
    ]);
    res.json({ default: config?.defaultValue ?? 0, overrides });
  })
);

const growthRateDefaultSchema = z.object({ value: z.number(), reason: z.string().min(1) });

adminRouter.patch(
  "/growth-rate/default",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { value, reason } = growthRateDefaultSchema.parse(req.body);
    const existing = await prisma.growthRateConfig.findUnique({ where: { id: "singleton" } });

    const updated = await prisma.growthRateConfig.upsert({
      where: { id: "singleton" },
      update: { defaultValue: value, editedBy: req.user!.id },
      create: { id: "singleton", defaultValue: value, editedBy: req.user!.id },
    });

    await prisma.growthRateAuditLog.create({
      data: {
        userId: req.user!.id,
        oldValue: existing?.defaultValue ?? null,
        newValue: value,
        departmentId: null,
        reason,
      },
    });

    res.json(updated);
  })
);

const growthRateOverrideSchema = z.object({
  departmentId: z.string(),
  value: z.number(),
  reason: z.string().min(1),
});

adminRouter.put(
  "/growth-rate/overrides",
  // Notes_2 item 2: Budget Officer can also edit the Departmental Exception
  // Table, alongside BC&A (FR-1.8's original owner).
  requireRole(RoleType.BCA_HEAD, RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { departmentId, value, reason } = growthRateOverrideSchema.parse(req.body);
    const existing = await prisma.growthRateOverride.findUnique({ where: { departmentId } });

    const updated = await prisma.growthRateOverride.upsert({
      where: { departmentId },
      update: { value, editedBy: req.user!.id },
      create: { departmentId, value, editedBy: req.user!.id },
    });

    await prisma.growthRateAuditLog.create({
      data: {
        userId: req.user!.id,
        oldValue: existing?.value ?? null,
        newValue: value,
        departmentId,
        reason,
      },
    });

    res.json(updated);
  })
);

adminRouter.delete(
  "/growth-rate/overrides/:departmentId",
  requireRole(RoleType.BCA_HEAD, RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.growthRateOverride.delete({ where: { departmentId: req.params.departmentId } });
    res.status(204).end();
  })
);

adminRouter.get(
  "/growth-rate/audit-log",
  requireRole(RoleType.BUDGET_OFFICER, RoleType.BCA_HEAD),
  asyncHandler(async (_req, res) => {
    const logs = await prisma.growthRateAuditLog.findMany({
      include: { department: true },
      orderBy: { timestamp: "desc" },
    });
    res.json(logs);
  })
);

// ---- Workflow stage due dates (FR-1.11) ----
// Global — Notes_2: one due date per named stage, applying to every
// department (no per-department setting).
adminRouter.get(
  "/workflow-stage-config",
  asyncHandler(async (_req, res) => {
    const configs = await prisma.workflowStageConfig.findMany({ orderBy: { stage: "asc" } });
    res.json(configs);
  })
);

const stageConfigSchema = z.object({
  stage: z.enum([
    "FINALIZE_FORECAST",
    "REQUEST_AND_AUTHORIZATION",
    "CENTRALIZED_L1_REVIEW",
    "CENTRALIZED_HEAD_REVIEW",
    "BCA_AND_FINALIZATION",
  ]),
  dueDate: z.string().datetime(),
});

adminRouter.put(
  "/workflow-stage-config",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { stage, dueDate } = stageConfigSchema.parse(req.body);
    const updated = await prisma.workflowStageConfig.upsert({
      where: { stage },
      update: { dueDate: new Date(dueDate), configuredBy: req.user!.id },
      create: { stage, dueDate: new Date(dueDate), configuredBy: req.user!.id },
    });
    res.json(updated);
  })
);

// ---- Hidden Menus (feature toggles) ----
// Read by every logged-in user's sidebar/guards, so any authenticated user
// can list them; only the Budget Officer switches them.
adminRouter.get(
  "/feature-toggles",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.featureToggle.findMany();
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const editorIds = rows.map((r) => r.updatedById).filter((id): id is string => !!id);
    const editors = new Map((await prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    res.json(
      FEATURE_TOGGLES.map((t) => {
        const row = byKey.get(t.key);
        return { ...t, enabled: row?.enabled ?? false, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedById ? (editors.get(row.updatedById) ?? null) : null };
      })
    );
  })
);

adminRouter.put(
  "/feature-toggles/:key",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const key = z.enum(FEATURE_TOGGLE_KEYS).parse(req.params.key);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const updated = await prisma.featureToggle.upsert({
      where: { key },
      update: { enabled, updatedById: req.user!.id },
      create: { key, enabled, updatedById: req.user!.id },
    });
    res.json(updated);
  })
);

// ---- Access Requests (from the login page's "Request access" form) ----
adminRouter.get(
  "/access-requests",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    const rows = await prisma.accessRequest.findMany({ include: { department: { select: { id: true, name: true } } }, orderBy: { createdAt: "desc" } });
    const deciderIds = rows.map((r) => r.decidedById).filter((id): id is string => !!id);
    const deciders = new Map((await prisma.user.findMany({ where: { id: { in: deciderIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    res.json(rows.map((r) => ({ ...r, fullName: accessRequestFullName(r), decidedBy: r.decidedById ? (deciders.get(r.decidedById) ?? null) : null })));
  })
);

const accessDecisionSchema = z.object({ note: z.string().trim().max(500).optional().nullable() });

async function pendingAccessRequest(id: string) {
  const request = await prisma.accessRequest.findUnique({ where: { id } });
  if (!request) throw new HttpError(404, "Access request not found.");
  if (request.status !== "PENDING") throw new HttpError(409, "This request has already been decided.");
  return request;
}

// "First M. Surname" - falls back to the username for requests filed before
// the full-name fields existed.
function accessRequestFullName(r: { firstName: string | null; middleInitial: string | null; lastName: string | null; username: string }) {
  if (!r.firstName || !r.lastName) return r.username;
  return [r.firstName, r.middleInitial ? `${r.middleInitial}.` : null, r.lastName].filter(Boolean).join(" ");
}

// Approving creates the account (name = the requested full name, in the
// requested department), along with any role assignments and access-group
// memberships the Budget Officer picked on the approval screen (both
// optional - same rows Role Assignments / Access Control would create).
// Gets the shared testing password like every other account until SSO is
// connected.
const accessApprovalSchema = accessDecisionSchema.extend({
  roles: z.array(z.object({ departmentId: z.string().min(1), roleType: z.nativeEnum(RoleType) })).default([]),
  groups: z.array(z.object({ group: z.enum(ACCESS_GROUPS), scope: z.string().trim().default("") })).default([]),
});

adminRouter.post(
  "/access-requests/:id/approve",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { note, roles, groups } = accessApprovalSchema.parse(req.body ?? {});
    const request = await pendingAccessRequest(req.params.id);
    const memberships = groups.map((g) => ({ group: g.group, scope: g.group === "BCA" || g.group === "MC" ? "" : g.scope }));
    const missingScope = memberships.find((g) => g.group !== "BCA" && g.group !== "MC" && !g.scope);
    if (missingScope) throw new HttpError(400, `Choose a department/SBU for the ${missingScope.group} access group.`);
    const roleDeptIds = [...new Set(roles.map((r) => r.departmentId))];
    if ((await prisma.department.count({ where: { id: { in: roleDeptIds } } })) !== roleDeptIds.length) throw new HttpError(400, "A role's department was not found.");

    const existing = await prisma.user.findUnique({ where: { email: request.email } });
    const passwordHash = await testPasswordHash();
    const result = await prisma.$transaction(async (tx) => {
      const user =
        existing ??
        (await tx.user.create({ data: { name: accessRequestFullName(request), email: request.email, departmentId: request.departmentId, passwordHash } }));
      if (roles.length > 0) {
        await tx.roleAssignment.createMany({ data: roles.map((r) => ({ ...r, userId: user.id, assignedById: req.user!.id })), skipDuplicates: true });
      }
      if (memberships.length > 0) {
        await tx.userGroupMembership.createMany({ data: memberships.map((g) => ({ ...g, userId: user.id })), skipDuplicates: true });
      }
      return tx.accessRequest.update({
        where: { id: request.id },
        data: { status: "APPROVED", decidedById: req.user!.id, decidedAt: new Date(), decisionNote: note || null, createdUserId: user.id },
      });
    });
    res.json(result);
  })
);

adminRouter.post(
  "/access-requests/:id/disapprove",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { note } = accessDecisionSchema.parse(req.body ?? {});
    const request = await pendingAccessRequest(req.params.id);
    const result = await prisma.accessRequest.update({
      where: { id: request.id },
      data: { status: "DISAPPROVED", decidedById: req.user!.id, decidedAt: new Date(), decisionNote: note || null },
    });
    res.json(result);
  })
);

// ---- Documentation threshold (Field 7) ----
adminRouter.get(
  "/documentation-threshold",
  asyncHandler(async (_req, res) => {
    const config = await prisma.documentationThresholdConfig.findUnique({ where: { id: "singleton" } });
    res.json(config ?? { amount: 0 });
  })
);

adminRouter.put(
  "/documentation-threshold",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { amount } = z.object({ amount: z.number().min(0) }).parse(req.body);
    const updated = await prisma.documentationThresholdConfig.upsert({
      where: { id: "singleton" },
      update: { amount },
      create: { id: "singleton", amount },
    });
    res.json(updated);
  })
);

// ---- Reason codes (FR-1.31) ----
adminRouter.get(
  "/reason-codes",
  asyncHandler(async (_req, res) => {
    const codes = await prisma.reasonCode.findMany({ where: { active: true }, orderBy: { label: "asc" } });
    res.json(codes);
  })
);

adminRouter.post(
  "/reason-codes",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { label } = z.object({ label: z.string().min(1) }).parse(req.body);
    const created = await prisma.reasonCode.create({ data: { label } });
    res.status(201).json(created);
  })
);

adminRouter.delete(
  "/reason-codes/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.reasonCode.update({ where: { id: req.params.id }, data: { active: false } });
    res.status(204).end();
  })
);

// ---- Board-approved budget (FR-1.32) ----
// Notes_8: "put separate fields for" GAE / DOE x 5 SBUs / Revenue x 5 SBUs
// (11 figures total) instead of one flat number. Returns every history row
// for the fiscal year across all category/SBU scopes in one call — Step5
// derives the "current" figure per scope client-side (latest setAt wins),
// same append-only history-log pattern as before, just no longer scoped to
// a single row per year.
adminRouter.get(
  "/board-approved-budget",
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const allHistory = await prisma.boardApprovedBudget.findMany({
      where: { fiscalYear },
      orderBy: { setAt: "desc" },
    });
    // SBU Finance members only see their own SBU(s)' figures.
    const scope = await finalizationViewScope(req.user!);
    const history = scope ? allHistory.filter((h) => inFinalizationScope(scope, h)) : allHistory;
    // setBy holds the saver's user id; add their name for the History view.
    const saverIds = [...new Set(history.map((h) => h.setBy))];
    const savers = saverIds.length ? await prisma.user.findMany({ where: { id: { in: saverIds } }, select: { id: true, name: true } }) : [];
    const nameById = new Map(savers.map((u) => [u.id, u.name]));
    res.json({ history: history.map((h) => ({ ...h, setByName: nameById.get(h.setBy) ?? null })) });
  })
);

// Saves the Board-Approved grid (see BoardApprovedGrid.tsx): one history row per cell
// whose amount changed. GAE is a single Corporate figure, stored without an SBU.
adminRouter.post(
  "/board-approved-budget/bulk",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { fiscalYear, cells } = z
      .object({
        fiscalYear: z.number().int(),
        cells: z
          .array(
            z.object({
              requestCategory: z.nativeEnum(RequestCategory),
              sbu: z.nativeEnum(Sbu).nullable().optional(),
              // Board-Approved NPC Budget cells (requestCategory NPC) are per NPC SBU,
              // each with an Original figure and an Additions/Reductions one.
              npcSbu: z.enum(NPC_SBU_VALUES).nullable().optional(),
              isAdjustment: z.boolean().optional(),
              // Only Interest expense, Other income and Additions/Reductions may be negative (checked below).
              amount: z.number(),
            })
          )
          .min(1),
      })
      .parse(req.body);
    const saved = await prisma.$transaction(async (tx) => {
      let count = 0;
      for (const cell of cells) {
        const isNpc = cell.requestCategory === RequestCategory.NPC;
        if (isNpc && !cell.npcSbu) throw new HttpError(400, "Each Board-Approved NPC Budget figure needs its NPC SBU.");
        const sbu = cell.requestCategory === RequestCategory.GAE || isNpc ? null : cell.sbu ?? null;
        const npcSbu = isNpc ? cell.npcSbu! : null;
        const isAdjustment = isNpc && !!cell.isAdjustment;
        // Other income may be negative (a net other loss) and Interest expense may be
        // negative (net interest income); other lines can't, except NPC Additions/Reductions.
        const mayBeNegative = isAdjustment || cell.requestCategory === RequestCategory.OTHER_INCOME || cell.requestCategory === RequestCategory.INTEREST_EXPENSE;
        if (!mayBeNegative && cell.amount < 0) {
          throw new HttpError(400, "Board-Approved amounts can't be negative - only Interest expense, Other income and Additions/Reductions can.");
        }
        const latest = await tx.boardApprovedBudget.findFirst({
          where: { fiscalYear, requestCategory: cell.requestCategory, sbu, npcSbu, isAdjustment },
          orderBy: { setAt: "desc" },
        });
        if (latest && latest.amount === cell.amount) continue;
        await tx.boardApprovedBudget.create({
          data: { fiscalYear, requestCategory: cell.requestCategory, sbu: sbu ?? undefined, npcSbu: npcSbu ?? undefined, isAdjustment, amount: cell.amount, setBy: req.user!.id },
        });
        count++;
      }
      return count;
    });
    res.status(201).json({ saved });
  })
);

adminRouter.post(
  "/board-approved-budget",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { fiscalYear, amount, requestCategory, sbu } = z
      .object({
        fiscalYear: z.number().int(),
        amount: z.number().min(0),
        requestCategory: z.nativeEnum(RequestCategory).default(RequestCategory.GAE),
        sbu: z.nativeEnum(Sbu).optional(),
      })
      .parse(req.body);
    // GAE and NPC each get one flat figure (NPC's breakdown dimension is
    // Head, not SBU - a separate concept, not tracked per-Head here); DOE
    // and Revenue are broken down per the 5 SBUs and require one.
    if ((requestCategory === RequestCategory.DOE || requestCategory === RequestCategory.REVENUE) && !sbu) {
      throw new HttpError(400, "Select an SBU for this category.");
    }
    const created = await prisma.boardApprovedBudget.create({
      data: {
        fiscalYear,
        amount,
        requestCategory,
        sbu: requestCategory === RequestCategory.GAE ? undefined : sbu,
        setBy: req.user!.id,
      },
    });
    res.status(201).json(created);
  })
);

// ---- Historical actuals reference data (SAP-pull stand-in, FR-1.10/1.19) ----
adminRouter.get(
  "/historical-actuals",
  asyncHandler(async (req, res) => {
    const departmentId = req.query.departmentId as string | undefined;
    const { targetCalendarYear } = await getFiscalCycle();
    const rows = await prisma.historicalActuals.findMany({
      where: { fiscalYear: targetCalendarYear, ...(departmentId ? { departmentId } : {}) },
      orderBy: { glDescription: "asc" },
    });
    res.json(rows);
  })
);

adminRouter.patch(
  "/historical-actuals/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        actuals2025: z.number().optional(),
        approvedBudget2026: z.number().optional(),
        ytdActuals2026: z.number().optional(),
      })
      .parse(req.body);
    const updated = await prisma.historicalActuals.update({ where: { id: req.params.id }, data: body });
    res.json(updated);
  })
);

const GAE_FORECAST_UPLOAD_MODULE = "gaeForecastUpload";

// Notes_6 (Forecast section): Budget Officer uploads an Excel with Expense
// Line Item / 2026 Approved Budget / 2026 YTD Actuals - these then show on
// the requesting departments' Forecast page, where they only edit the
// remaining months.
adminRouter.post(
  "/historical-actuals/upload",
  requireRole(RoleType.BUDGET_OFFICER),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, "No file uploaded.");
    const result = await parseForecastTemplate(req.file.buffer);
    // Shown on the Admin Console's GAE Forecast Import as "currently loaded" -
    // kept in the same status table the SAP syncs report to, as its own
    // module row, rather than a table of its own.
    const now = new Date();
    const lastUpload = {
      fileName: req.file.originalname,
      uploadedByName: req.user!.name,
      created: result.created,
      updated: result.updated,
      skipped: result.errors?.length ?? 0,
    };
    await prisma.sapSyncStatus.upsert({
      where: { module: GAE_FORECAST_UPLOAD_MODULE },
      create: { module: GAE_FORECAST_UPLOAD_MODULE, status: "success", finishedAt: now, lastSuccessAt: now, resultJson: lastUpload },
      update: { status: "success", finishedAt: now, lastSuccessAt: now, resultJson: lastUpload, error: null },
    });
    res.json(result);
  })
);

adminRouter.get(
  "/historical-actuals/upload-status",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    const row = await prisma.sapSyncStatus.findUnique({ where: { module: GAE_FORECAST_UPLOAD_MODULE } });
    res.json(row?.lastSuccessAt ? { uploadedAt: row.lastSuccessAt, ...(row.resultJson as Record<string, unknown>) } : null);
  })
);

// Real-SAP-data alternative to the manual upload above - see
// syncHistoricalActualsFromSap()'s own doc comment for the CC-GL matching
// limitation (a GL-CC pair shared by more than one catalog item can't be
// auto-resolved and is reported back instead, not silently guessed at).
//
// Runs in the background (see lib/backgroundSync.ts) and returns
// immediately - this used to await the sync inline on the request, which
// could sit past the frontend's own request timeout on a big pull (the
// broker paces itself under a shared rate limit, so a full sync easily
// takes longer than a normal request should). This also now runs
// automatically every 10 minutes (see index.ts's startup scheduler) - this
// route is for an on-demand refresh, not the only way the data ever
// updates. Poll GET .../sync-sap/status for the result.
adminRouter.post(
  "/historical-actuals/sync-sap",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    const started = startBackgroundSync("historicalActuals", syncHistoricalActualsFromSap);
    if (!started) throw new HttpError(409, "A SAP sync is already in progress.");
    res.status(202).json({ status: "started" });
  })
);

adminRouter.get(
  "/historical-actuals/sync-sap/status",
  asyncHandler(async (_req, res) => {
    res.json((await getSyncStatus("historicalActuals")) ?? { module: "historicalActuals", status: "idle" });
  })
);

// ---- Access Control ("Budgeting System_User Management") ----
// The group -> module matrix itself lives in code (lib/accessControl.ts);
// membership (who is in which group, under which scope) is editable here.
const GROUP_LABELS: Record<string, string> = {
  BCA: "Budget, Controls & Analysis",
  CD: "Centralized Departments",
  NCD: "Non-centralized Departments",
  MC: "Mancom",
  SF: "SBU Finance",
  NPC: "NPC SBU",
};

adminRouter.get(
  "/access-control",
  asyncHandler(async (_req, res) => {
    const memberships = await prisma.userGroupMembership.findMany({
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: [{ group: "asc" }, { scope: "asc" }],
    });
    res.json({
      matrix: await getEffectiveMatrix(),
      defaults: ACCESS_MATRIX,
      groups: ACCESS_GROUPS.map((g) => ({
        group: g,
        label: GROUP_LABELS[g],
        members: memberships
          .filter((m) => m.group === g)
          .map((m) => ({ id: m.id, userId: m.user.id, name: m.user.name, email: m.user.email, scope: m.scope }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      })),
    });
  })
);

const membershipSchema = z.object({
  userId: z.string().min(1),
  group: z.enum(ACCESS_GROUPS),
  scope: z.string().trim().default(""),
});

adminRouter.post(
  "/access-control/members",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { userId, group, scope } = membershipSchema.parse(req.body);
    const groupScope = group === "BCA" || group === "MC" ? "" : scope;
    const created = await prisma.userGroupMembership.upsert({
      where: { userId_group_scope: { userId, group, scope: groupScope } },
      update: {},
      create: { userId, group, scope: groupScope },
    });
    res.status(201).json(created);
  })
);

adminRouter.delete(
  "/access-control/members/:id",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    await prisma.userGroupMembership.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  })
);

const matrixCellSchema = z.object({
  key: z.string().min(1),
  group: z.enum(["CD", "NCD", "MC", "SF", "NPC"]),
  allowed: z.boolean(),
});

adminRouter.put(
  "/access-control/matrix",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (req, res) => {
    const { key, group, allowed } = matrixCellSchema.parse(req.body);
    const def = ACCESS_MATRIX.find((r) => r.key === key);
    if (!def) throw new HttpError(400, "Unknown access key.");
    // Back at the workbook default => drop the override instead of storing a redundant row.
    if ((def[group] === "P") === allowed) {
      await prisma.accessMatrixCell.deleteMany({ where: { key, group } });
    } else {
      await prisma.accessMatrixCell.upsert({ where: { key_group: { key, group } }, update: { allowed }, create: { key, group, allowed } });
    }
    invalidateAccessMatrix();
    res.json({ ok: true });
  })
);

adminRouter.delete(
  "/access-control/matrix",
  requireRole(RoleType.BUDGET_OFFICER),
  asyncHandler(async (_req, res) => {
    await prisma.accessMatrixCell.deleteMany();
    invalidateAccessMatrix();
    res.json({ ok: true });
  })
);
