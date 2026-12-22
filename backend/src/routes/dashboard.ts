import { Router } from "express";
import ExcelJS from "exceljs";
import { prisma } from "../prisma";
import { asyncHandler } from "../asyncHandler";
import { RequestCategory, RoleType } from "@prisma/client";
import { requireAuth, requireRoleOrAccess } from "../middleware/auth";
import { computeRemainingPool, listPoolConsumingRequests } from "../services/budgetCalcService";
import { getFiscalCycle } from "../lib/fiscalCycle";
import { CORE_CENTRALIZED_DEPARTMENT_NAMES } from "../lib/coreDepartments";
import { NPC_UNCOUNTED_STAGES } from "../services/boardCheckReport";
import { NPC_SBU_OPTIONS } from "../lib/npcSbu";
import { canAccessBulkUploadBatch } from "../lib/bulkUploadAccess";
import { fetchCcGlOptions } from "../lib/pyBackendClient";

export const dashboardRouter = Router();

// The SBU Budget Upload Template's categories, in the Home page's order.
const SBU_TOTALS_CATEGORIES: RequestCategory[] = [
  RequestCategory.DOE,
  RequestCategory.COMMISSION,
  RequestCategory.REVENUE,
  RequestCategory.COST_OF_SALES,
  RequestCategory.DEPRECIATION_AMORTIZATION,
  RequestCategory.INTEREST_EXPENSE,
];

// A category's latest Board-Approved figure per SBU ("" when it was set
// without one). history must be newest first.
function latestBoardApprovedPerSbu(history: { requestCategory: RequestCategory | null; sbu: string | null; amount: number }[], category: RequestCategory) {
  const latest = new Map<string, number>();
  for (const h of history) {
    if (h.requestCategory !== category) continue;
    const k = h.sbu ?? "";
    if (!latest.has(k)) latest.set(k, h.amount);
  }
  return latest;
}

dashboardRouter.use(requireAuth);

// The Budget Officer's Home page: company-wide totals instead of one
// department's card. GAE = every core department's Cap & Pool added up (each
// with its own growth rate), plus the Board-Approved G&A figure; NPC = the
// Board-Approved NPC Budget (Original + Additions/Reductions, all NPC SBUs)
// against its Total Approved and Proposed requests. Registered before
// "/:departmentId" so "totals" isn't read as a department id.
dashboardRouter.get(
  "/totals",
  requireRoleOrAccess([RoleType.BUDGET_OFFICER], "finalization"),
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);

    const core = await prisma.department.findMany({ where: { name: { in: CORE_CENTRALIZED_DEPARTMENT_NAMES } } });
    const pools = await Promise.all(core.map((d) => computeRemainingPool(d.id, fiscalYear)));
    const sum = (pick: (p: (typeof pools)[number]) => number) => pools.reduce((s, p) => s + pick(p), 0);

    const history = await prisma.boardApprovedBudget.findMany({ where: { fiscalYear }, orderBy: { setAt: "desc" } });
    const boardGae = history.find((h) => h.requestCategory === RequestCategory.GAE)?.amount ?? null;
    // Latest Original + latest Additions/Reductions per NPC SBU.
    const npcLatest = new Map<string, number>();
    for (const h of history) {
      if (h.requestCategory !== RequestCategory.NPC || !h.npcSbu) continue;
      const k = `${h.npcSbu}|${h.isAdjustment}`;
      if (!npcLatest.has(k)) npcLatest.set(k, h.amount);
    }
    const boardNpc = npcLatest.size ? [...npcLatest.values()].reduce((s, v) => s + v, 0) : null;
    const npcRequests = await prisma.budgetRequest.findMany({
      where: { requestCategory: RequestCategory.NPC, fiscalYear, currentStage: { notIn: NPC_UNCOUNTED_STAGES } },
      select: { proposedAmount: true, budgetCutAmount: true, currentStage: true },
    });
    const npcApproved = npcRequests.filter((r) => r.currentStage === "APPROVED").reduce((s, r) => s + r.proposedAmount - r.budgetCutAmount, 0);
    const npcProposed = npcRequests.filter((r) => r.currentStage !== "APPROVED").reduce((s, r) => s + r.proposedAmount - r.budgetCutAmount, 0);

    // SBU Budget, one line per SBU Budget Upload Template category: the
    // Board-Approved figure (latest per SBU, all SBUs added up) against that
    // category's requests - counted the same way as NPC above.
    const sbuRequests = await prisma.budgetRequest.findMany({
      where: { requestCategory: { in: SBU_TOTALS_CATEGORIES }, fiscalYear, currentStage: { notIn: NPC_UNCOUNTED_STAGES } },
      select: { requestCategory: true, proposedAmount: true, budgetCutAmount: true, currentStage: true },
    });
    const sbu = SBU_TOTALS_CATEGORIES.map((category) => {
      const latestPerSbu = latestBoardApprovedPerSbu(history, category);
      const boardApproved = latestPerSbu.size ? [...latestPerSbu.values()].reduce((s, v) => s + v, 0) : null;
      const rows = sbuRequests.filter((r) => r.requestCategory === category);
      const net = (list: typeof rows) => list.reduce((s, r) => s + r.proposedAmount - r.budgetCutAmount, 0);
      const approved = net(rows.filter((r) => r.currentStage === "APPROVED"));
      const proposed = net(rows.filter((r) => r.currentStage !== "APPROVED"));
      return { category, boardApproved, approved, proposed, requestCount: rows.length, available: (boardApproved ?? 0) - approved - proposed };
    });

    res.json({
      fiscalYear,
      gae: {
        departmentCount: core.length,
        cap: sum((p) => p.value),
        actualsYtd2026: sum((p) => p.actualsYtd2026),
        remainingForecast2026: sum((p) => p.remainingForecast2026),
        portalRequests: sum((p) => p.totalPortalRequests),
        remainingPool: sum((p) => p.remainingPool),
        boardApproved: boardGae,
      },
      npc: {
        boardApproved: boardNpc,
        approved: npcApproved,
        proposed: npcProposed,
        requestCount: npcRequests.length,
        available: (boardNpc ?? 0) - npcApproved - npcProposed,
      },
      sbu,
    });
  })
);

// Drill-downs behind the Budget Officer totals' request tiles, one category
// at a time:
//   - GAE: the same requests listPoolConsumingRequests returns for each core
//     department (GAE only), grouped by the department that owns the line
//     item - backs "GAE Portal Approved and Pending Requests".
//   - NPC: every NPC request the "Total Approved and Proposed" tile counts,
//     grouped by NPC SBU.
// Groups with no requests are omitted.
type TotalsCategory = "GAE" | "NPC";
const parseTotalsCategory = (v: unknown): TotalsCategory => (v === "NPC" ? "NPC" : "GAE");

async function totalPortalRequestGroups(fiscalYear: number, category: TotalsCategory) {
  if (category === "NPC") {
    const requests = await prisma.budgetRequest.findMany({
      where: { requestCategory: RequestCategory.NPC, fiscalYear, currentStage: { notIn: NPC_UNCOUNTED_STAGES } },
      include: { expenseLineItem: true, department: true, createdBy: { select: { name: true, email: true } } },
      orderBy: { updatedAt: "desc" },
    });
    return NPC_SBU_OPTIONS.map((o) => {
      const inSbu = requests.filter((r) => r.npcSbu === o.value);
      // Same net as the tile (proposed - budget cut).
      const total = inSbu.reduce((s, r) => s + r.proposedAmount - r.budgetCutAmount, 0);
      return { department: { id: o.value, name: o.label }, total, requests: inSbu };
    }).filter((g) => g.requests.length > 0);
  }
  const core = await prisma.department.findMany({
    where: { name: { in: CORE_CENTRALIZED_DEPARTMENT_NAMES } },
    orderBy: { name: "asc" },
  });
  const groups = await Promise.all(
    core.map(async (d) => {
      const requests = await listPoolConsumingRequests(d.id, fiscalYear);
      const total = requests.reduce((s, r) => s + Math.max(0, r.proposedAmount - r.budgetCutAmount), 0);
      return { department: { id: d.id, name: d.name }, total, requests };
    })
  );
  return groups.filter((g) => g.requests.length > 0);
}

dashboardRouter.get(
  "/totals/requests",
  requireRoleOrAccess([RoleType.BUDGET_OFFICER], "finalization"),
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const category = parseTotalsCategory(req.query.category);
    res.json({ fiscalYear, category, groups: await totalPortalRequestGroups(fiscalYear, category) });
  })
);

// The request lines behind one row of the Home page's SBU Budget table
// (?category=DOE|COMMISSION|...), counted exactly the way /totals counts them,
// plus each SBU's Board-Approved figure for that category.
dashboardRouter.get(
  "/totals/sbu-requests",
  requireRoleOrAccess([RoleType.BUDGET_OFFICER], "finalization"),
  asyncHandler(async (req, res) => {
    const category = SBU_TOTALS_CATEGORIES.find((c) => c === req.query.category);
    if (!category) {
      res.status(400).json({ error: "Unknown SBU Budget category." });
      return;
    }
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const [history, requests, { costCenters, glAccounts }] = await Promise.all([
      prisma.boardApprovedBudget.findMany({ where: { fiscalYear, requestCategory: category }, orderBy: { setAt: "desc" } }),
      prisma.budgetRequest.findMany({
        where: { requestCategory: category, fiscalYear, currentStage: { notIn: NPC_UNCOUNTED_STAGES } },
        select: {
          id: true,
          ticketNumber: true,
          budgetCode: true,
          sbu: true,
          costCenter: true,
          glAccount: true,
          proposedAmount: true,
          budgetCutAmount: true,
          currentStage: true,
          createdAt: true,
          createdBy: { select: { name: true } },
          bulkUploadBatch: { select: { id: true, sourceFileRef: true, uploadedById: true } },
          expenseLineItem: { select: { name: true, costCenter: true, glAccount: true } },
        },
        orderBy: [{ sbu: "asc" }, { createdAt: "desc" }, { budgetCode: "asc" }],
      }),
      // Names only - if the master list can't be read, the codes still show.
      fetchCcGlOptions().catch(() => ({ costCenters: [], glAccounts: [] }) as Awaited<ReturnType<typeof fetchCcGlOptions>>),
    ]);
    const ccName = new Map(costCenters.map((c) => [c.code, c.name]));
    const glName = new Map(glAccounts.map((g) => [g.code, g.name]));
    // "Download source file" only shows on lines whose upload this user may open.
    const uploads = new Map(requests.flatMap((r) => (r.bulkUploadBatch ? [[r.bulkUploadBatch.id, r.bulkUploadBatch] as const] : [])));
    const downloadable = new Set<string>();
    for (const upload of uploads.values()) if (await canAccessBulkUploadBatch(req.user!, upload)) downloadable.add(upload.id);
    res.json({
      fiscalYear,
      category,
      boardApproved: [...latestBoardApprovedPerSbu(history, category)].map(([sbu, amount]) => ({ sbu: sbu || null, amount })),
      requests: requests.map(({ createdBy, expenseLineItem, bulkUploadBatch, ...r }) => {
        const costCenter = r.costCenter || expenseLineItem?.costCenter || null;
        const glAccount = r.glAccount || expenseLineItem?.glAccount || null;
        return {
          ...r,
          costCenter,
          glAccount,
          costCenterName: costCenter ? ccName.get(costCenter) ?? null : null,
          glAccountName: glAccount ? glName.get(glAccount) ?? null : null,
          lineItem: expenseLineItem?.name ?? null,
          requestedBy: createdBy.name,
          // Which upload the line came from, so the page lists each upload as one row.
          uploadId: bulkUploadBatch?.id ?? null,
          bulkUploadBatch: bulkUploadBatch && downloadable.has(bulkUploadBatch.id) ? { id: bulkUploadBatch.id, sourceFileRef: bulkUploadBatch.sourceFileRef } : null,
        };
      }),
    });
  })
);

const STAGE_LABELS: Record<string, string> = {
  DEPT_HEAD_REVIEW: "Dept Head Review",
  CFO_APPROVAL: "CFO Approval",
  CENTRALIZED_L1_REVIEW: "Centralized Dept Requestor/Reviewer",
  CENTRALIZED_HEAD_REVIEW: "Centralized Head Review",
  CENTRALIZED_HEAD_2_REVIEW: "2nd Centralized Head Review",
  BCA_HEAD_REVIEW: "BC&A Head Review",
  BUDGET_OFFICER_REVIEW: "Budget Officer Review",
  APPROVED: "Approved",
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const totalsTitle = (fiscalYear: number, category: TotalsCategory) =>
  category === "NPC" ? `${fiscalYear} NPC Approved and Proposed Requests` : `${fiscalYear} GAE Portal Approved and Pending Requests`;

// Excel export of the same drill-down: a Summary sheet (one row per group)
// and a Requests sheet (one row per request, with its monthly spread) that
// can be filtered or pivoted.
dashboardRouter.get(
  "/totals/requests/export",
  requireRoleOrAccess([RoleType.BUDGET_OFFICER], "finalization"),
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const category = parseTotalsCategory(req.query.category);
    const workbook = await buildTotalPortalRequestsWorkbook(fiscalYear, category);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${category} Requests ${fiscalYear}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);

export async function buildTotalPortalRequestsWorkbook(fiscalYear: number, category: TotalsCategory = "GAE") {
  const [groups, { costCenters, glAccounts }] = await Promise.all([
    totalPortalRequestGroups(fiscalYear, category),
    // Names only - if the master list can't be read, the codes still export.
    fetchCcGlOptions().catch(() => ({ costCenters: [], glAccounts: [] }) as Awaited<ReturnType<typeof fetchCcGlOptions>>),
  ]);
  const ccName = new Map(costCenters.map((c) => [c.code, c.name]));
  const glName = new Map(glAccounts.map((g) => [g.code, g.name]));
  const isNpc = category === "NPC";
  const groupLabel = isNpc ? "NPC SBU" : "Owning (Centralized) Department";
  const money = "#,##0;(#,##0);-";

  const workbook = new ExcelJS.Workbook();
  const summary = workbook.addWorksheet("Summary");
  summary.addRow([totalsTitle(fiscalYear, category)]).font = { bold: true, size: 13 };
  summary.addRow(["Net of budget cuts. Drafts, returned, disapproved and cancelled requests are not counted."]).font = { italic: true, color: { argb: "FF64748B" } };
  summary.addRow([]);
  const sumHeader = summary.addRow([groupLabel, "# Requests", "Net Amount"]);
  sumHeader.font = { bold: true };
  const firstSumRow = sumHeader.number + 1;
  for (const g of groups) summary.addRow([g.department.name, g.requests.length, g.total]);
  const lastSumRow = summary.rowCount;
  const totalRow = summary.addRow(
    groups.length === 0
      ? ["Total", 0, 0]
      : [
          "Total",
          { formula: `SUM(B${firstSumRow}:B${lastSumRow})`, result: groups.reduce((s, g) => s + g.requests.length, 0) },
          { formula: `SUM(C${firstSumRow}:C${lastSumRow})`, result: groups.reduce((s, g) => s + g.total, 0) },
        ]
  );
  totalRow.font = { bold: true };
  summary.getColumn(1).width = 40;
  summary.getColumn(2).width = 12;
  summary.getColumn(3).width = 18;
  summary.getColumn(3).numFmt = money;

  const sheet = workbook.addWorksheet("Requests");
  const header = [
    groupLabel,
    "Ticket #",
    "Budget Code",
    ...(isNpc ? ["Project Title", "Location"] : ["Expense Category", "Expense Line Item"]),
    "GL Account",
    "GL Account Name",
    "Cost Center",
    "Cost Center Name",
    "Originating Department",
    "Requested By",
    "Stage",
    ...MONTHS,
    "Proposed Amount",
    "Budget Cut",
    "Net Amount",
    "Business Justification",
    "Last Updated",
  ];
  sheet.addRow(header).font = { bold: true };
  for (const g of groups) {
    for (const r of g.requests) {
      const monthly = Array.isArray(r.monthlyAmounts) ? (r.monthlyAmounts as number[]) : [];
      const net = r.proposedAmount - r.budgetCutAmount;
      const glAccount = r.glAccount || r.expenseLineItem?.glAccount || "";
      const costCenter = r.costCenter || r.expenseLineItem?.costCenter || "";
      sheet.addRow([
        g.department.name,
        r.ticketNumber ?? "",
        r.budgetCode ?? r.expenseLineItem?.budgetCode ?? "",
        ...(isNpc
          ? [r.projectTitle ?? r.expenseLineItem?.name ?? "", r.npcLocation ?? ""]
          : [r.expenseLineItem?.category ?? "", r.expenseLineItem?.name ?? ""]),
        glAccount,
        glName.get(glAccount) ?? "",
        costCenter,
        ccName.get(costCenter) ?? "",
        r.department.name,
        r.createdBy.name,
        STAGE_LABELS[r.currentStage] ?? r.currentStage,
        ...MONTHS.map((_, i) => Number(monthly[i] ?? 0)),
        r.proposedAmount,
        r.budgetCutAmount,
        isNpc ? net : Math.max(0, net),
        r.businessJustification ?? "",
        r.updatedAt,
      ]);
    }
  }
  const firstMoneyCol = header.indexOf("Jan") + 1;
  const textWidths = isNpc ? [22, 16, 16, 36, 16] : [32, 16, 16, 26, 32];
  const widths = [...textWidths, 12, 32, 12, 32, 28, 28, 26, ...MONTHS.map(() => 12), 16, 13, 16, 60, 14];
  widths.forEach((w, i) => (sheet.getColumn(i + 1).width = w));
  for (let c = firstMoneyCol; c < firstMoneyCol + MONTHS.length + 3; c++) sheet.getColumn(c).numFmt = money;
  sheet.getColumn(header.length).numFmt = "yyyy-mm-dd";
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: header.length } };
  return workbook;
}

// FR-1.6 — Cap / Remaining Pool, recomputed live on every read.
dashboardRouter.get(
  "/:departmentId",
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const result = await computeRemainingPool(req.params.departmentId, fiscalYear);
    res.json(result);
  })
);

// Drill-down for the "Portal Requests" stat tile — the individual requests
// that make up computeRemainingPool's totalPortalRequests sum.
dashboardRouter.get(
  "/:departmentId/requests",
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const requests = await listPoolConsumingRequests(req.params.departmentId, fiscalYear);
    res.json(requests);
  })
);

dashboardRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { targetCalendarYear } = await getFiscalCycle();
    const fiscalYear = Number(req.query.fiscalYear ?? targetCalendarYear);
    const departments = await prisma.department.findMany();
    const results = await Promise.all(
      departments.map(async (d) => ({
        department: d,
        ...(await computeRemainingPool(d.id, fiscalYear)),
      }))
    );
    res.json(results);
  })
);
