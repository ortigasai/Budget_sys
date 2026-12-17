import { BudgetCodePrefixKind, Prisma, RequestStage } from "@prisma/client";
import { HttpError } from "../httpError";
import { prisma } from "../prisma";
import { buildExpenseLineItemId, parseExpenseLineItemsBuffer } from "../lib/expenseLineItemCatalog";
import { formatBudgetCode, getBudgetCodePrefixCode, nextBudgetCode } from "../lib/budgetCode";
import { getFiscalCycle } from "../lib/fiscalCycle";
import { splitDepartmentList } from "../lib/departmentVisibility";
import { assigneeForStage, isOwnL1Reviewer, nextStageAfter } from "./approvalChain";

// Same fuzzy name-matching convention prisma/importCentralizedReviewers.ts
// uses for columns J/K, folded into the main catalog upload so a future
// re-upload keeps Centralized Dept Requestor/Reviewer and Centralized Dept
// Head in sync too, instead of needing that separate script forever.
const nameTokens = (n: string) =>
  n
    .toLowerCase()
    .replace(/[^a-zñ ]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !["jr", "sr", "ii", "iii"].includes(t));

type CatalogRow = { id: string; name: string; companyId: string | null; ownerDepartmentId: string };
const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

// The uploaded row a no-longer-listed item's requests should follow: same
// name and owning department (never another department's - that would hand
// the requests to different reviewers), preferring the same company; a
// different company only when it's the one row left by that name (e.g. a
// per-company item merged into one).
function findReplacement<T extends CatalogRow>(item: CatalogRow, uploaded: T[]): T | null {
  const candidates = uploaded.filter((u) => u.ownerDepartmentId === item.ownerDepartmentId && sameName(u.name, item.name));
  return candidates.find((u) => u.companyId === item.companyId) ?? (candidates.length === 1 ? candidates[0] : null);
}

export interface ExpenseLineItemUploadResult {
  ok: boolean;
  created: number;
  updated: number;
  removed: number;
  migratedRequests: { name: string; reason: string }[];
  skippedRemovals: { name: string; reason: string }[];
  // Requests that were waiting on a previous Centralized Dept Requestor/Reviewer.
  reroutedRequests: { name: string; reason: string }[];
  errors: string[];
}

// A request keeps the Centralized Dept Requestor/Reviewer (column J) it was
// given when it reached Centralized L1 Review, so one waiting there when the
// workbook names someone else would stay with the previous person. It follows
// the workbook instead - and when the new reviewer is the requestor, it moves
// on as if just submitted (no reviewing your own request; see chainFor).
// Left alone: requests someone reassigned by hand, and items with no reviewer
// in column J. A request returned to this stage goes to the new reviewer even
// if that's the requestor, so the return is dealt with rather than skipped.
export async function rerouteWaitingL1Requests(tx: Prisma.TransactionClient): Promise<{ name: string; reason: string }[]> {
  const waiting = await tx.budgetRequest.findMany({
    where: { currentStage: RequestStage.CENTRALIZED_L1_REVIEW, expenseLineItem: { centralizedReviewerId: { not: null } } },
    include: { expenseLineItem: true, reviewDecisions: { orderBy: { timestamp: "desc" }, take: 1 } },
  });
  const moved: { request: (typeof waiting)[number]; assigneeId: string | null }[] = [];
  for (const r of waiting) {
    const reviewerId = r.expenseLineItem!.centralizedReviewerId;
    const last = r.reviewDecisions[0]?.decision;
    if (r.assigneeId === reviewerId || last === "REASSIGN") continue;
    const next = isOwnL1Reviewer(r) && last !== "RETURN" ? nextStageAfter(r, r.currentStage) : null;
    const assigneeId = next ? assigneeForStage(r, next) : reviewerId;
    await tx.budgetRequest.update({ where: { id: r.id }, data: { currentStage: next ?? r.currentStage, assigneeId } });
    moved.push({ request: r, assigneeId });
  }
  const people = await tx.user.findMany({ where: { id: { in: moved.flatMap((m) => [m.assigneeId, m.request.assigneeId]).filter((id): id is string => !!id) } }, select: { id: true, name: true } });
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? "the next reviewer";
  return moved.map(({ request, assigneeId }) => ({
    name: `${request.ticketNumber ?? "No ticket"} ${request.expenseLineItem!.name}`,
    reason: request.assigneeId ? `from ${nameOf(request.assigneeId)} to ${nameOf(assigneeId)}` : `to ${nameOf(assigneeId)}`,
  }));
}

// Admin Console "Upload Template" button (override mode): every row in the
// file is upserted by the same category+name+company id the seed importer
// uses, then any existing STANDARD item *not* present in the file is
// deleted — the file becomes the new source of truth for the catalog. Items
// still referenced by an existing BudgetRequest can't just be deleted
// (foreign key), but a request shouldn't be stuck pointing at a stale,
// unmaintained row (with a stale budget code) just because the row's
// category or company changed and its id (built from category+name+company)
// changed with it. If a row this update would otherwise remove has a clear
// match among the rows just upserted (see findReplacement), existing
// requests are moved onto that row and the stale one is removed; anything
// else (e.g. renamed) is retired - off the list - and its requests wait for
// the Budget Officer to pick the replacement (moveRetiredItemRequests).
export async function overrideExpenseLineItemsFromUpload(
  buffer: Buffer,
  managedBy: string
): Promise<ExpenseLineItemUploadResult> {
  const rows = await parseExpenseLineItemsBuffer(buffer);
  if (rows.length === 0) {
    return {
      ok: false,
      created: 0,
      updated: 0,
      removed: 0,
      migratedRequests: [],
      skippedRemovals: [],
      reroutedRequests: [],
      errors: ["No valid rows found in the uploaded file."],
    };
  }

  const companies = await prisma.company.findMany();
  const companyByCode = new Map(companies.map((c) => [c.code, c]));
  // Not restricted to employeeIdNumber != null - some CD-tab-only people
  // have no official employee-list record (see importCentralizedReviewers.ts).
  const allUsers = await prisma.user.findMany();
  const findUserByName = (name: string) => {
    const t = nameTokens(name);
    if (t.length === 0) return null;
    const exact = allUsers.filter((e) => nameTokens(e.name).join(" ") === t.join(" "));
    if (exact.length === 1) return exact[0];
    const loose = allUsers.filter((e) => {
      const et = nameTokens(e.name);
      return et[0] === t[0] && et[et.length - 1] === t[t.length - 1];
    });
    return loose.length === 1 ? loose[0] : null;
  };
  // A cell can list more than one co-head, comma-separated - takes the
  // first name that resolves to a real employee.
  const firstMatchingUserId = (cellValue: string | null): string | undefined => {
    if (!cellValue) return undefined;
    for (const candidate of cellValue.split(",").map((s) => s.trim()).filter(Boolean)) {
      const user = findUserByName(candidate);
      if (user) return user.id;
    }
    return undefined;
  };
  const errors: string[] = [];
  rows.forEach((row) => {
    if (row.companyCode && !companyByCode.has(row.companyCode)) {
      errors.push(`Row ${row.sheetRow} ("${row.name}"): unknown company code "${row.companyCode}".`);
    }
  });
  // A line item is keyed by category + name + company, so two rows sharing
  // all three would silently overwrite each other on upsert - reject instead.
  const rowsById = new Map<string, number[]>();
  for (const row of rows) {
    const id = buildExpenseLineItemId(row.category, row.name, row.companyCode);
    rowsById.set(id, [...(rowsById.get(id) ?? []), row.sheetRow]);
  }
  for (const sheetRows of rowsById.values()) {
    if (sheetRows.length < 2) continue;
    const row = rows.find((r) => r.sheetRow === sheetRows[0])!;
    errors.push(
      `Rows ${sheetRows.join(", ")} are the same line item ("${row.category}" / "${row.name}" / company ${row.companyCode ?? "blank"}) - fill in a different Company for each, or remove the extra rows.`
    );
  }
  if (errors.length > 0) {
    return { ok: false, created: 0, updated: 0, removed: 0, migratedRequests: [], skippedRemovals: [], reroutedRequests: [], errors };
  }

  // Resolved ahead of the transaction below - CD-prefix lookups and Budget
  // Code sequence numbers aren't part of the catalog-row transactional
  // consistency this override needs, so there's no reason to route them
  // through `tx` (see importExpenseLineItems.ts for the same fallback logic).
  const { targetCalendarYear } = await getFiscalCycle();
  const cdPrefixCache = new Map<string, string | null>();
  const resolveBudgetCode = async (row: (typeof rows)[number]) => {
    if (row.budgetCodePrefix && row.budgetCodeNum != null) {
      return formatBudgetCode(row.budgetCodePrefix, targetCalendarYear, row.budgetCodeNum);
    }
    if (!cdPrefixCache.has(row.departmentName)) {
      cdPrefixCache.set(
        row.departmentName,
        await getBudgetCodePrefixCode(BudgetCodePrefixKind.CENTRALIZED_DEPARTMENT, row.departmentName)
      );
    }
    const prefixCode = cdPrefixCache.get(row.departmentName);
    return prefixCode ? await nextBudgetCode(prefixCode, targetCalendarYear) : null;
  };

  const result = await prisma.$transaction(
    async (tx) => {
      const departmentCache = new Map<string, string>();
      const keepIds = new Set<string>();
      let created = 0;
      let updated = 0;

      const resolveDepartmentId = async (name: string) => {
        let id = departmentCache.get(name);
        if (!id) {
          const dept = await tx.department.upsert({
            where: { name },
            update: {},
            create: { name, type: "CENTRALIZED" },
          });
          id = dept.id;
          departmentCache.set(name, id);
        }
        return id;
      };

      // Known department names, for splitting a multi-department "Visible
      // only to" cell (column R) without breaking names that contain a comma.
      const knownDepartmentNames = (await tx.department.findMany({ select: { name: true } })).map((d) => d.name);

      for (const row of rows) {
        const departmentId = await resolveDepartmentId(row.departmentName);
        const visibleToDepartmentIds: string[] = [];
        for (const name of splitDepartmentList(row.visibleToDepartmentName, knownDepartmentNames)) {
          visibleToDepartmentIds.push(await resolveDepartmentId(name));
        }
        const visibleToDepartmentId = visibleToDepartmentIds[0] ?? null;

        const companyId = row.companyCode ? companyByCode.get(row.companyCode)!.id : undefined;
        const id = buildExpenseLineItemId(row.category, row.name, row.companyCode);
        keepIds.add(id);

        const budgetCode = await resolveBudgetCode(row);
        const centralizedReviewerId = firstMatchingUserId(row.centralizedReviewerName);
        const centralizedHeadId = firstMatchingUserId(row.centralizedHeadName);
        const existing = await tx.expenseLineItem.findUnique({ where: { id } });
        await tx.expenseLineItem.upsert({
          where: { id },
          update: {
            // Back on the list if an earlier upload had retired it.
            status: "STANDARD",
            category: row.category,
            description: row.description,
            glAccount: row.glAccount,
            costCenter: row.costCenter,
            ownerDepartmentId: departmentId,
            companyId,
            extraFieldsConfig: row.extraFieldsConfig as any,
            requiresMobilePolicy: row.requiresMobilePolicy,
            spendGridComputation: row.spendGridComputation,
            spendGridFrequency: row.spendGridFrequency,
            sampleCharges: row.sampleCharges,
            visibleToDepartmentId,
            budgetCode: budgetCode ?? undefined,
            // undefined (not null) when the cell is blank/unmatched - leaves
            // whatever's already set untouched rather than clobbering it.
            centralizedReviewerId,
            centralizedHeadId,
          },
          create: {
            id,
            name: row.name,
            category: row.category,
            description: row.description,
            glAccount: row.glAccount,
            costCenter: row.costCenter,
            ownerDepartmentId: departmentId,
            companyId,
            extraFieldsConfig: row.extraFieldsConfig as any,
            requiresMobilePolicy: row.requiresMobilePolicy,
            spendGridComputation: row.spendGridComputation,
            spendGridFrequency: row.spendGridFrequency,
            sampleCharges: row.sampleCharges,
            visibleToDepartmentId,
            managedBy,
            budgetCode,
            centralizedReviewerId,
            centralizedHeadId,
          },
        });
        await tx.expenseLineItemVisibleDepartment.deleteMany({ where: { expenseLineItemId: id } });
        if (visibleToDepartmentIds.length > 0) {
          await tx.expenseLineItemVisibleDepartment.createMany({
            data: [...new Set(visibleToDepartmentIds)].map((departmentId) => ({ expenseLineItemId: id, departmentId })),
            skipDuplicates: true,
          });
        }
        if (existing) updated++;
        else created++;
      }

      // Line items added through an approved New Expense Line Item Request
      // (isCustom) aren't in the workbook - keep them rather than removing
      // them as "no longer listed".
      const existingStandard = await tx.expenseLineItem.findMany({ where: { status: "STANDARD", isCustom: false } });
      const toRemove = existingStandard.filter((item) => !keepIds.has(item.id));
      const uploaded = await tx.expenseLineItem.findMany({ where: { id: { in: [...keepIds] } } });
      // Forecast rows (HistoricalActuals) point at line items too, with no
      // cascade - deleting one of those would abort the whole upload, so it's
      // retired (off the list) instead.
      const removeOrRetire = async (id: string) => {
        if (await tx.historicalActuals.count({ where: { expenseLineItemId: id } })) {
          await tx.expenseLineItem.update({ where: { id }, data: { status: "RETIRED" } });
        } else {
          await tx.expenseLineItem.delete({ where: { id } });
        }
      };
      let removed = 0;
      const migratedRequests: { name: string; reason: string }[] = [];
      const skippedRemovals: { name: string; reason: string }[] = [];
      for (const item of toRemove) {
        const requestCount = await tx.budgetRequest.count({ where: { expenseLineItemId: item.id } });
        if (requestCount > 0) {
          // The row itself is gone from the file, but the same item may have
          // resurfaced under a different category or company (and therefore
          // a different id) among the rows just upserted — e.g. "Accident
          // Insurance" moving from its own category into "Manpower", or
          // "Video & Photo Coverage" losing its per-company split. Follow
          // existing requests onto that row (and its budget code) instead of
          // stranding them on an unmaintained duplicate.
          const replacement = findReplacement(item, uploaded);
          if (replacement) {
            await tx.budgetRequest.updateMany({
              where: { expenseLineItemId: item.id },
              data: { expenseLineItemId: replacement.id },
            });
            await removeOrRetire(item.id);
            migratedRequests.push({
              name: item.name,
              reason: `${requestCount} existing request(s) moved to the updated "${replacement.category}" row`,
            });
            continue;
          }
          // No clear replacement (e.g. renamed) - off the list, but kept for
          // its requests until the Budget Officer moves them onto the right
          // row (Admin Console > Expense Line Items > Retired line items).
          await tx.expenseLineItem.update({ where: { id: item.id }, data: { status: "RETIRED" } });
          skippedRemovals.push({ name: item.name, reason: `retired — ${requestCount} existing request(s) still on it; pick its replacement below` });
          continue;
        }
        await removeOrRetire(item.id);
        removed++;
      }

      const reroutedRequests = await rerouteWaitingL1Requests(tx);
      return { created, updated, removed, migratedRequests, skippedRemovals, reroutedRequests };
    },
    { maxWait: 15000, timeout: 60000 }
  );

  return { ok: true, ...result, errors: [] };
}

// Admin Console > Expense Line Items > "Retired line items still used by
// requests": retired items (no longer in the catalog upload, or removed by
// hand) that requests other than cancelled/rejected ones still point at -
// those requests still show the retired item's old name and budget code.
const CLOSED_STAGES = [RequestStage.CANCELLED, RequestStage.REJECTED];

export async function listRetiredItemsInUse() {
  const items = await prisma.expenseLineItem.findMany({
    where: { status: "RETIRED", budgetRequests: { some: { currentStage: { notIn: CLOSED_STAGES } } } },
    include: { company: true, ownerDepartment: { select: { id: true, name: true } } },
    orderBy: [{ category: "asc" }, { name: "asc" }],
  });
  const counts = await prisma.budgetRequest.groupBy({
    by: ["expenseLineItemId"],
    where: { expenseLineItemId: { in: items.map((i) => i.id) }, currentStage: { notIn: CLOSED_STAGES } },
    _count: { _all: true },
  });
  const countOf = new Map(counts.map((c) => [c.expenseLineItemId, c._count._all]));
  return items.map((i) => ({ ...i, openRequestCount: countOf.get(i.id) ?? 0 }));
}

// Moves every request on a retired item onto its replacement in the current
// catalog, so they show the replacement's name, GL-CC and budget code.
export async function moveRetiredItemRequests(itemId: string, targetId: string) {
  const [item, target] = await Promise.all([
    prisma.expenseLineItem.findUniqueOrThrow({ where: { id: itemId } }),
    prisma.expenseLineItem.findUniqueOrThrow({ where: { id: targetId } }),
  ]);
  if (item.status !== "RETIRED") throw new HttpError(409, `"${item.name}" is still on the standard list.`);
  if (target.status !== "STANDARD") throw new HttpError(400, `"${target.name}" isn't on the standard list - pick a current line item.`);
  const { count } = await prisma.budgetRequest.updateMany({ where: { expenseLineItemId: item.id }, data: { expenseLineItemId: target.id } });
  return { moved: count, target: { id: target.id, name: target.name, budgetCode: target.budgetCode } };
}
