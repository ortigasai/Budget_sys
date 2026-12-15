import { Fragment, useCallback, useMemo, useState } from "react";
import { SortableHeader } from "../components/SortableHeader";
import { ColumnFilterCell, FilterStatus } from "../components/ColumnFilters";
import { useColumnFilters } from "../lib/useColumnFilters";
import { useTableSort } from "../lib/useTableSort";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, downloadFile, requestLineDisplay, type AdditionalHeadcountRequest, type BudgetRequest, type MobilePhoneBudgetRequest, type NewExpenseRequest, type Office365AccountRequest, type RevenueBatchSummary } from "../api/client";
import { STAGE_LABELS, StatusBadge } from "../components/StatusBadge";
import { PageHeader } from "../components/PageHeader";
import { ApproverPicker } from "../components/ApproverPicker";
import { SBU_BATCH_TYPES } from "../components/SbuTypeSwitch";
import { STAGE_LABELS as REVENUE_STAGE_LABELS } from "./newRequest/RevenueRequestTab";

const REQUEST_CATEGORY_LABELS: Record<string, string> = {
  GAE: "GAE",
  DOE: "DOE",
  NPC: "NPC",
  REVENUE: "Revenue",
  COMMISSION: "Commission",
  COST_OF_SALES: "Cost of Sales",
  DEPRECIATION_AMORTIZATION: "Depreciation & Amortization",
  INTEREST_EXPENSE: "Interest Expense",
};

// Rows still in play - the only ones My Requests' multi-select offers.
const TERMINAL_STAGES = new Set(["APPROVED", "CANCELLED", "REJECTED", "UPLOADED_TO_SAP"]);

const MY_REQUEST_COLUMNS = [
  { key: "type", label: "Type" },
  { key: "item", label: "Item" },
  { key: "ticket", label: "Ticket #" },
  { key: "budgetCode", label: "Budget Code" },
  { key: "proposed", label: "Proposed Amount", numeric: true },
  { key: "cut", label: "Budget Cut", numeric: true },
  { key: "approved", label: "Approved Amount", numeric: true },
  { key: "stage", label: "Stage" },
];

// This page only queried /budget-requests/my-requests, so Additional
// Headcount Requests — a separate model with its own workflow — never
// showed up here even though the requestor submitted them. Once approved, a
// headcount request also auto-generates an Office 365 Account request and a
// Mobile Phone budget request (see headcountWorkflowService.ts) — separate
// models, but they exist *because of* that one headcount request, so they're
// nested underneath it as a sub-section rather than sorted in as their own
// top-level rows.
// Note 11 §16 follow-up - Revenue's own "My Revenue Requests" list (inside
// the New Request/Forecast Revenue tab) was removed; revenue batches now
// show here as a third row kind instead, same as headcount above. The SBU
// Budget "Upload Template" flow (DOE/Commission/Cost of Sales/Depreciation &
// Amortization/Interest Expense - see SbuBatchUploadTab.tsx/doeBatches.ts's
// createSbuBatchRouter) adds a fourth kind: one row per uploaded template, at
// every stage. Its lines still fan out into the category's normal per-line
// review once submitted, so the row shows each stage its lines are at and
// can be expanded to list (and open) the lines themselves.
// SBU Budget (Upload Template) uploads - DOE, Commission, Cost of Sales,
// Depreciation & Amortization, Interest Expense - show as ONE row per uploaded
// template, at every stage (draft or submitted), instead of one row per
// CC/GL line. The lines are still separate requests with their own review
// chain; they're listed underneath the upload's row on demand.
type SbuUploadRow = { kind: "sbu-upload"; id: string; createdAt: string; rows: BudgetRequest[]; tab: string; label: string; sourceFileRef: string };

type TopLevelRow =
  | { kind: "budget"; id: string; createdAt: string; data: BudgetRequest }
  | {
      kind: "headcount";
      id: string;
      createdAt: string;
      data: AdditionalHeadcountRequest;
      office365: Office365AccountRequest | null;
      mobilePhone: MobilePhoneBudgetRequest | null;
    }
  | { kind: "revenue"; id: string; createdAt: string; data: RevenueBatchSummary }
  | SbuUploadRow;

const SBU_TYPE_BY_CATEGORY = new Map<string, (typeof SBU_BATCH_TYPES)[number]>(SBU_BATCH_TYPES.map((t) => [t.category, t]));
// An upload's lines share one Ticket #, so they're listed by Budget Code.
const byBudgetCode = (a: BudgetRequest, b: BudgetRequest) => (a.budgetCode ?? "").localeCompare(b.budgetCode ?? "", undefined, { numeric: true });

// "BS-27-805 – BS-27-808" for an upload's lines (first and last, numerically).
function valueRange(values: (string | null | undefined)[]) {
  const v = values.filter((x): x is string => !!x).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (v.length === 0) return null;
  return v.length === 1 || v[0] === v[v.length - 1] ? v[0] : `${v[0]} – ${v[v.length - 1]}`;
}

function uploadTotals(rows: BudgetRequest[]) {
  const proposed = rows.reduce((s, r) => s + r.proposedAmount, 0);
  const cut = rows.reduce((s, r) => s + r.budgetCutAmount, 0);
  return { proposed, cut, approved: proposed - cut };
}

// Each stage an upload's lines are at, with how many lines are there.
function stageCounts(rows: BudgetRequest[]) {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.currentStage, (counts.get(r.currentStage) ?? 0) + 1);
  return [...counts.entries()];
}

// Ids of a row's requests that can still be submitted/cancelled from here.
function openRequestIds(row: TopLevelRow): string[] {
  if (row.kind === "budget") return TERMINAL_STAGES.has(row.data.currentStage) ? [] : [row.id];
  if (row.kind === "sbu-upload") return row.rows.filter((r) => !TERMINAL_STAGES.has(r.currentStage)).map((r) => r.id);
  return [];
}

function sbuUploadLabel(row: SbuUploadRow) {
  const n = row.rows.length;
  return `${row.rows[0]?.sbu ?? "SBU"} template upload — ${n} line${n === 1 ? "" : "s"}`;
}

const amount = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });

const NEW_EXPENSE_STATUS: Record<NewExpenseRequest["status"], { label: string; className: string }> = {
  PENDING: { label: "Pending - Budget Officer", className: "bg-amber-100 text-amber-800" },
  APPROVED: { label: "Approved - added to the standard list", className: "bg-emerald-100 text-emerald-800" },
  DISAPPROVED: { label: "Disapproved", className: "bg-red-100 text-red-700" },
};

// "This expense isn't in the standard list" requests (requests to add a line
// item to the standard list - not budget requests, so not in the table below).
function MyNewExpenseRequests() {
  const { data: requests = [] } = useQuery({
    queryKey: ["new-expense-requests", "mine"],
    queryFn: async () => (await api.get<NewExpenseRequest[]>("/new-expense-requests/mine")).data,
  });
  if (requests.length === 0) return null;
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-2 text-xs font-semibold tracking-wide text-emerald-800">New Expense Line Item Requests</div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-slate-500">
          <tr>
            <th className="py-1 pr-3 font-medium">Expense</th>
            <th className="py-1 pr-3 font-medium">Submitted</th>
            <th className="py-1 pr-3 font-medium">Status</th>
            <th className="py-1 font-medium">Budget Officer's comment</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {requests.map((r) => (
            <tr key={r.id}>
              <td className="py-1.5 pr-3 font-medium text-slate-800">{r.name}</td>
              <td className="py-1.5 pr-3 text-slate-600">{new Date(r.createdAt).toLocaleDateString()}</td>
              <td className="py-1.5 pr-3">
                <span className={`rounded px-2 py-0.5 text-xs font-medium ${NEW_EXPENSE_STATUS[r.status].className}`}>{NEW_EXPENSE_STATUS[r.status].label}</span>
              </td>
              <td className="py-1.5 text-slate-600">{r.decisionNote ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Manpower Request rows: "Manpower - Additional" / "Manpower - Replacement",
// and the item names the resigned employee for a replacement.
function manpowerTypeLabel(d: AdditionalHeadcountRequest) {
  return d.requestType === "REPLACEMENT" ? "Manpower - Replacement" : "Manpower - Additional";
}
function manpowerItemLabel(d: AdditionalHeadcountRequest) {
  const base = `${d.code ?? "Draft"} — ${d.position} (Rank ${d.rank})`;
  return d.requestType === "REPLACEMENT" && d.resignedEmployeeName ? `${base} · replaces ${d.resignedEmployeeName}` : base;
}

export function MyRequestsPage() {
  const { data: budgetRequests = [], isLoading: budgetLoading } = useQuery({
    queryKey: ["my-requests"],
    queryFn: async () => (await api.get<BudgetRequest[]>("/budget-requests/my-requests")).data,
  });
  const { data: headcountRequests = [], isLoading: headcountLoading } = useQuery({
    queryKey: ["additional-headcount", "my-requests"],
    queryFn: async () => (await api.get<AdditionalHeadcountRequest[]>("/additional-headcount/my-requests")).data,
  });
  const { data: office365Requests = [], isLoading: office365Loading } = useQuery({
    queryKey: ["additional-headcount", "office365", "my-requests"],
    queryFn: async () => (await api.get<Office365AccountRequest[]>("/additional-headcount/office365/my-requests")).data,
  });
  const { data: mobilePhoneRequests = [], isLoading: mobilePhoneLoading } = useQuery({
    queryKey: ["additional-headcount", "mobile-phone-budget", "my-requests"],
    queryFn: async () => (await api.get<MobilePhoneBudgetRequest[]>("/additional-headcount/mobile-phone-budget/my-requests")).data,
  });
  // Same query key RevenueRequestTab's own mutations already invalidate
  // (upload/override/submit/cancel), so this list stays fresh after any of
  // those actions even though it's rendered from a different page now.
  const { data: revenueBatches = [], isLoading: revenueLoading } = useQuery({
    queryKey: ["revenue-batches", "mine"],
    queryFn: async () => (await api.get<RevenueBatchSummary[]>("/revenue-batches/mine")).data,
  });
  // Revenue rows are always shown as the aggregated "revenue" batch row
  // below (every stage, including APPROVED) rather than individually -
  // /budget-requests/my-requests returns every BudgetRequest unfiltered, so
  // without this a Revenue line item would show up twice: once here, once
  // inside its batch row.
  const displayedBudgetRequests = useMemo(() => budgetRequests.filter((r) => r.requestCategory !== "REVENUE"), [budgetRequests]);

  // Lines from an SBU template upload are grouped into one row per upload;
  // everything else stays one row per request.
  const { plainBudgetRequests, sbuUploadRows } = useMemo(() => {
    const plain: BudgetRequest[] = [];
    const groups = new Map<string, SbuUploadRow>();
    for (const r of displayedBudgetRequests) {
      const type = r.bulkUploadBatch ? SBU_TYPE_BY_CATEGORY.get(r.requestCategory) : undefined;
      if (!type || !r.bulkUploadBatch) {
        plain.push(r);
        continue;
      }
      const group = groups.get(r.bulkUploadBatch.id);
      if (group) {
        group.rows.push(r);
        if (r.createdAt < group.createdAt) group.createdAt = r.createdAt;
      } else {
        groups.set(r.bulkUploadBatch.id, { kind: "sbu-upload", id: r.bulkUploadBatch.id, createdAt: r.createdAt, rows: [r], tab: type.tab, label: type.label, sourceFileRef: r.bulkUploadBatch.sourceFileRef });
      }
    }
    for (const g of groups.values()) g.rows.sort(byBudgetCode);
    return { plainBudgetRequests: plain, sbuUploadRows: [...groups.values()] };
  }, [displayedBudgetRequests]);

  const isLoading = budgetLoading || headcountLoading || office365Loading || mobilePhoneLoading || revenueLoading;
  const rows = useMemo<TopLevelRow[]>(() => {
    const combined: TopLevelRow[] = [
      ...plainBudgetRequests.map((r) => ({ kind: "budget" as const, id: r.id, createdAt: r.createdAt, data: r })),
      ...headcountRequests.map((r) => ({
        kind: "headcount" as const,
        id: r.id,
        createdAt: r.createdAt,
        data: r,
        office365: office365Requests.find((o) => o.additionalHeadcountRequest.id === r.id) ?? null,
        mobilePhone: mobilePhoneRequests.find((m) => m.additionalHeadcountRequest.id === r.id) ?? null,
      })),
      ...revenueBatches.map((r) => ({ kind: "revenue" as const, id: r.id, createdAt: r.createdAt, data: r })),
      ...sbuUploadRows,
    ];
    return combined.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [plainBudgetRequests, headcountRequests, office365Requests, mobilePhoneRequests, revenueBatches, sbuUploadRows]);

  const totalCount = plainBudgetRequests.length + headcountRequests.length + office365Requests.length + mobilePhoneRequests.length + revenueBatches.length + sbuUploadRows.length;

  // What each column shows, per row kind - shared by sorting and the per-column filters.
  const getValue = useCallback((row: TopLevelRow, key: string): string | number | null => {
    if (row.kind === "headcount") {
      const d = row.data;
      return { type: manpowerTypeLabel(d), item: manpowerItemLabel(d), stage: STAGE_LABELS[d.currentStage] ?? d.currentStage }[key] ?? null;
    }
    if (row.kind === "revenue") {
      const d = row.data;
      return { type: "Revenue", item: `${d.sbu} — ${d.company?.name ?? "—"}`, proposed: d.totalAmount, stage: REVENUE_STAGE_LABELS[d.currentStage] ?? d.currentStage }[key] ?? null;
    }
    if (row.kind === "sbu-upload") {
      const totals = uploadTotals(row.rows);
      return (
        {
          type: row.label,
          item: sbuUploadLabel(row),
          ticket: valueRange(row.rows.map((r) => r.ticketNumber)),
          budgetCode: valueRange(row.rows.map((r) => requestLineDisplay(r).budgetCode)),
          proposed: totals.proposed,
          cut: totals.cut,
          approved: totals.approved,
          stage: stageCounts(row.rows).map(([s]) => STAGE_LABELS[s] ?? s).join(", "),
        }[key] ?? null
      );
    }
    const d = row.data;
    switch (key) {
      case "type":
        return REQUEST_CATEGORY_LABELS[d.requestCategory] ?? d.requestCategory;
      case "item":
        return requestLineDisplay(d).name;
      case "ticket":
        return d.ticketNumber ?? null;
      case "budgetCode":
        return requestLineDisplay(d).budgetCode ?? null;
      case "proposed":
        return d.proposedAmount;
      case "cut":
        return d.budgetCutAmount;
      case "approved":
        return d.proposedAmount - d.budgetCutAmount;
      case "stage":
        return STAGE_LABELS[d.currentStage] ?? d.currentStage;
      default:
        return null;
    }
  }, []);
  const { filtered: visibleRows, filters, setFilter, clearFilters, activeCount } = useColumnFilters(rows, getValue);
  const { sorted, sortKey, sortDir, toggle } = useTableSort(visibleRows, getValue);

  // Multi-select: Submit (drafts) or Cancel several budget requests at once
  // via /budget-requests/bulk-action - each item runs its normal checks and
  // any failure is listed with its reason.
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Picked once for the whole selection and applied to every selected draft
  // on Submit; left blank, each draft keeps the approver it already has.
  const [bulkApproverId, setBulkApproverId] = useState("");
  const [bulkResult, setBulkResult] = useState<{ action: "SUBMIT" | "CANCEL"; succeeded: number; failed: { id: string; error: string }[] } | null>(null);
  const selectableIds = useMemo(() => sorted.flatMap(openRequestIds), [sorted]);
  const selectedIds = selectableIds.filter((id) => selected.has(id));
  const selectedDraftCount = budgetRequests.filter((r) => selectedIds.includes(r.id) && r.currentStage === "DRAFT").length;
  const allSelected = selectableIds.length > 0 && selectedIds.length === selectableIds.length;
  // Ticking an upload's row selects every open line in it.
  const toggleMany = (ids: string[]) =>
    setSelected((cur) => {
      const next = new Set(cur);
      const allOn = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (allOn) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  const isRowSelected = (row: TopLevelRow) => {
    const ids = openRequestIds(row);
    return ids.length > 0 && ids.every((id) => selected.has(id));
  };
  const [expandedUploads, setExpandedUploads] = useState<Set<string>>(new Set());
  const toggleExpanded = (id: string) =>
    setExpandedUploads((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const bulkMutation = useMutation({
    mutationFn: async (action: "SUBMIT" | "CANCEL") => ({
      action,
      ...(await api.post<{ succeeded: string[]; failed: { id: string; error: string }[] }>("/budget-requests/bulk-action", { ids: selectedIds, action, approverId: action === "SUBMIT" && bulkApproverId ? bulkApproverId : undefined })).data,
    }),
    onSuccess: (res) => {
      setBulkResult({ action: res.action, succeeded: res.succeeded.length, failed: res.failed });
      setSelected(new Set(res.failed.map((f) => f.id)));
      queryClient.invalidateQueries({ queryKey: ["my-requests"] });
    },
    onError: (err: any) => setBulkResult({ action: "SUBMIT", succeeded: 0, failed: [{ id: "", error: err.response?.data?.error ?? "Action failed." }] }),
  });
  const requestLabel = (id: string) => {
    const r = budgetRequests.find((b) => b.id === id);
    return r ? `${r.ticketNumber ?? "—"} — ${requestLineDisplay(r).name}` : "";
  };

  return (
    <div className="space-y-4">
      <PageHeader subtitle={`${totalCount} request(s) submitted`} />
      <MyNewExpenseRequests />
      {isLoading ? (
        <div className="text-sm text-slate-400">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white/60 p-6 text-center text-sm text-slate-400">No requests yet.</div>
      ) : (
        <>
        <FilterStatus count={visibleRows.length} total={rows.length} activeCount={activeCount} onClear={clearFilters} />
        {selectedIds.length > 0 && (
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm">
            <span className="pb-2 font-medium text-emerald-900">{selectedIds.length} selected</span>
            {selectedDraftCount > 0 && (
              <div className="w-72">
                <ApproverPicker label="Department Head / Approver" value={bulkApproverId} onChange={setBulkApproverId} optional />
              </div>
            )}
            <button
              type="button"
              onClick={() => bulkMutation.mutate("SUBMIT")}
              disabled={bulkMutation.isPending}
              className="mb-1 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
            >
              Submit for Approval
            </button>
            <button
              type="button"
              onClick={() => window.confirm(`Cancel ${selectedIds.length} request(s)? This can't be undone.`) && bulkMutation.mutate("CANCEL")}
              disabled={bulkMutation.isPending}
              className="mb-1 rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              Cancel Request
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="pb-2 text-xs text-slate-500 hover:text-slate-700">
              Clear selection
            </button>
            {bulkMutation.isPending && <span className="pb-2 text-xs text-slate-500">Working…</span>}
            {selectedDraftCount > 0 && <span className="w-full text-xs text-slate-500">The approver picked here is applied to every selected draft on Submit. Leave it blank to keep each draft's own approver.</span>}
          </div>
        )}
        {bulkResult && (
          <div className={`rounded-lg border p-3 text-xs ${bulkResult.failed.length ? "border-amber-200 bg-amber-50 text-amber-900" : "border-emerald-200 bg-emerald-50 text-emerald-800"}`}>
            <div className="flex items-start gap-2">
              <div className="font-medium">
                {bulkResult.action === "SUBMIT" ? "Submitted" : "Cancelled"} {bulkResult.succeeded} request(s).
                {bulkResult.failed.length > 0 && ` ${bulkResult.failed.length} couldn't be ${bulkResult.action === "SUBMIT" ? "submitted" : "cancelled"} (still selected):`}
              </div>
              <button type="button" onClick={() => setBulkResult(null)} className="ml-auto text-slate-400 hover:text-slate-600" aria-label="Dismiss">
                ×
              </button>
            </div>
            {bulkResult.failed.length > 0 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {bulkResult.failed.map((f) => (
                  <li key={f.id}>
                    {f.id && <span className="font-medium">{requestLabel(f.id)}:</span>} {f.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
          <table className="w-full text-sm">
            <thead className="bg-emerald-50 text-left text-xs tracking-wide text-emerald-800">
              <tr>
                <th rowSpan={2} className="w-8 px-3 py-2 align-middle">
                  <input
                    type="checkbox"
                    aria-label="Select all open requests"
                    checked={allSelected}
                    disabled={selectableIds.length === 0}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(selectableIds))}
                  />
                </th>
                <SortableHeader label="Type" sortKey="type" activeKey={sortKey} dir={sortDir} onToggle={toggle} className="px-4 py-2" />
                <SortableHeader label="Item" sortKey="item" activeKey={sortKey} dir={sortDir} onToggle={toggle} className="px-4 py-2" />
                <SortableHeader label="Ticket #" sortKey="ticket" activeKey={sortKey} dir={sortDir} onToggle={toggle} className="px-4 py-2" />
                <SortableHeader label="Budget Code" sortKey="budgetCode" activeKey={sortKey} dir={sortDir} onToggle={toggle} className="px-4 py-2" />
                <SortableHeader label="Proposed Amount" sortKey="proposed" activeKey={sortKey} dir={sortDir} onToggle={toggle} align="right" className="px-4 py-2" />
                <SortableHeader label="Budget Cut" sortKey="cut" activeKey={sortKey} dir={sortDir} onToggle={toggle} align="right" className="px-4 py-2" />
                <SortableHeader label="Approved Amount" sortKey="approved" activeKey={sortKey} dir={sortDir} onToggle={toggle} align="right" className="px-4 py-2" />
                <SortableHeader label="Stage" sortKey="stage" activeKey={sortKey} dir={sortDir} onToggle={toggle} className="px-4 py-2" />
              </tr>
              <tr className="border-t border-emerald-100 bg-white">
                {MY_REQUEST_COLUMNS.map((c) => (
                  <ColumnFilterCell key={c.key} columnKey={c.key} label={c.label} numeric={c.numeric} filters={filters} onChange={setFilter} />
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row, i) => (
                <Fragment key={row.id}>
                  <tr className={`border-t border-slate-100 ${isRowSelected(row) ? "bg-emerald-50/70" : i % 2 === 1 ? "bg-slate-50/60" : ""}`}>
                    <td className="w-8 px-3 py-2">
                      {openRequestIds(row).length > 0 && (
                        <input
                          type="checkbox"
                          aria-label={`Select ${row.kind === "budget" ? row.data.ticketNumber ?? "request" : row.kind === "sbu-upload" ? sbuUploadLabel(row) : "request"}`}
                          checked={isRowSelected(row)}
                          onChange={() => toggleMany(openRequestIds(row))}
                        />
                      )}
                    </td>
                    {row.kind === "budget" ? (
                      <>
                        <td className="px-4 py-2 text-xs font-medium text-slate-500">{REQUEST_CATEGORY_LABELS[row.data.requestCategory] ?? row.data.requestCategory}</td>
                        <td className="px-4 py-2">
                          <Link to={`/requests/${row.data.id}`} className="font-medium text-emerald-800 hover:underline">
                            {requestLineDisplay(row.data).name}
                          </Link>
                          {row.data.bulkUploadBatch && (
                            <button
                              onClick={() => downloadFile(`/budget-requests/bulk-upload/${row.data.bulkUploadBatch!.id}/source-file`, row.data.bulkUploadBatch!.sourceFileRef)}
                              className="block text-xs text-emerald-700 hover:underline"
                            >
                              Download source file
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-2 text-slate-500">{row.data.ticketNumber ?? "—"}</td>
                        <td className="px-4 py-2 text-slate-500">{requestLineDisplay(row.data).budgetCode ?? "—"}</td>
                        <td className="px-4 py-2 font-medium text-slate-700">{row.data.proposedAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                        {/* Notes_10: "Budget Cut" and "Approved Amount" —
                            only the Budget Officer can set budgetCutAmount
                            (enforced at /budget-requests/:id/budget-cut,
                            requireRole(BUDGET_OFFICER), applied at Step5);
                            this just surfaces what they set, net of it. */}
                        <td className="px-4 py-2 text-slate-500">{row.data.budgetCutAmount > 0 ? `${row.data.budgetCutAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}` : "—"}</td>
                        <td className="px-4 py-2 font-medium text-emerald-800">{(row.data.proposedAmount - row.data.budgetCutAmount).toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                        <td className="px-4 py-2">
                          <StatusBadge stage={row.data.currentStage} />
                          <PendingReviewers names={row.data.pendingReviewers} />
                        </td>
                      </>
                    ) : row.kind === "headcount" ? (
                      <>
                        <td className="px-4 py-2 text-xs font-medium text-slate-500">{manpowerTypeLabel(row.data)}</td>
                        <td className="px-4 py-2">
                          <Link to={`/requests/headcount/${row.data.id}`} className="font-medium text-emerald-800 hover:underline">
                            {manpowerItemLabel(row.data)}
                          </Link>
                        </td>
                        {/* Notes_11: Additional Manpower requests carry no
                            dollar amount / SAP figure of their own — N/A
                            (not "—") makes explicit these columns just don't
                            apply here, rather than reading as missing data. */}
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2">
                          <StatusBadge stage={row.data.currentStage} />
                          <PendingReviewers names={row.data.pendingReviewers} />
                        </td>
                      </>
                    ) : row.kind === "revenue" ? (
                      <>
                        <td className="px-4 py-2 text-xs font-medium text-slate-500">Revenue</td>
                        <td className="px-4 py-2">
                          <Link to={`/requests/new?tab=revenue&batch=${row.data.id}`} className="font-medium text-emerald-800 hover:underline">
                            {row.data.sbu} — {row.data.company?.name ?? "—"}
                          </Link>
                        </td>
                        {/* Revenue batches carry a total tied to the
                            Board-Approved Budget, not a per-line budget code/
                            cut/approved-amount split - N/A for the columns
                            that don't apply, same convention headcount uses
                            above. */}
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 font-medium text-slate-700">{row.data.totalAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2 text-slate-400">N/A</td>
                        <td className="px-4 py-2">{REVENUE_STAGE_LABELS[row.data.currentStage] ?? row.data.currentStage}</td>
                      </>
                    ) : (
                      (() => {
                        const totals = uploadTotals(row.rows);
                        const stages = stageCounts(row.rows);
                        const pending = [...new Set(row.rows.flatMap((r) => r.pendingReviewers ?? []))];
                        return (
                          <>
                            <td className="px-4 py-2 text-xs font-medium text-slate-500">{row.label}</td>
                            <td className="px-4 py-2">
                              <Link to={`/requests/new?tab=${row.tab}&batch=${row.id}`} className="font-medium text-emerald-800 hover:underline">
                                {sbuUploadLabel(row)}
                              </Link>
                              <button
                                onClick={() => downloadFile(`/budget-requests/bulk-upload/${row.id}/source-file`, row.sourceFileRef)}
                                className="block text-xs text-emerald-700 hover:underline"
                              >
                                Download source file
                              </button>
                              <button type="button" onClick={() => toggleExpanded(row.id)} className="block text-xs text-slate-500 hover:text-slate-700 hover:underline">
                                {expandedUploads.has(row.id) ? "Hide lines" : `Show ${row.rows.length} line${row.rows.length === 1 ? "" : "s"}`}
                              </button>
                            </td>
                            <td className="px-4 py-2 text-slate-500">{valueRange(row.rows.map((r) => r.ticketNumber)) ?? "—"}</td>
                            <td className="px-4 py-2 text-slate-500">{valueRange(row.rows.map((r) => requestLineDisplay(r).budgetCode)) ?? "—"}</td>
                            <td className="px-4 py-2 font-medium text-slate-700">{amount(totals.proposed)}</td>
                            <td className="px-4 py-2 text-slate-500">{totals.cut > 0 ? amount(totals.cut) : "—"}</td>
                            <td className="px-4 py-2 font-medium text-emerald-800">{amount(totals.approved)}</td>
                            <td className="px-4 py-2">
                              <div className="flex flex-wrap items-center gap-1">
                                {stages.map(([stage, count]) => (
                                  <span key={stage} className="inline-flex items-center gap-1">
                                    <StatusBadge stage={stage} />
                                    {stages.length > 1 && <span className="text-xs text-slate-500">×{count}</span>}
                                  </span>
                                ))}
                              </div>
                              <PendingReviewers names={pending} />
                            </td>
                          </>
                        );
                      })()
                    )}
                  </tr>
                  {row.kind === "sbu-upload" &&
                    expandedUploads.has(row.id) &&
                    row.rows.map((r) => (
                      <tr key={r.id} className="border-t border-dashed border-slate-100 bg-slate-50/40">
                        <td />
                        <td className="px-4 py-1.5 pl-8 text-xs text-slate-400">
                          <span className="mr-1 text-slate-300">↳</span>Line
                        </td>
                        <td className="px-4 py-1.5">
                          <Link to={`/requests/${r.id}`} className="text-slate-600 hover:underline">
                            {requestLineDisplay(r).name}
                          </Link>
                        </td>
                        <td className="px-4 py-1.5 text-slate-500">{r.ticketNumber ?? "—"}</td>
                        <td className="px-4 py-1.5 text-slate-500">{requestLineDisplay(r).budgetCode ?? "—"}</td>
                        <td className="px-4 py-1.5 text-slate-600">{amount(r.proposedAmount)}</td>
                        <td className="px-4 py-1.5 text-slate-500">{r.budgetCutAmount > 0 ? amount(r.budgetCutAmount) : "—"}</td>
                        <td className="px-4 py-1.5 text-slate-600">{amount(r.proposedAmount - r.budgetCutAmount)}</td>
                        <td className="px-4 py-1.5">
                          <StatusBadge stage={r.currentStage} />
                          <PendingReviewers names={r.pendingReviewers} />
                        </td>
                      </tr>
                    ))}
                  {row.kind === "headcount" && row.office365 && (
                    <tr className="border-t border-dashed border-slate-100 bg-slate-50/40">
                      <td />
                      <td className="px-4 py-1.5 pl-8 text-xs text-slate-400">
                        <span className="mr-1 text-slate-300">↳</span>Office 365 Account
                      </td>
                      <td className="px-4 py-1.5">
                        <Link to={`/requests/headcount/${row.data.id}`} className="text-slate-500 hover:underline">
                          Follow-on of {row.data.code} — {row.data.position}
                        </Link>
                      </td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5">
                        <StatusBadge stage={row.office365.stage} />
                      </td>
                    </tr>
                  )}
                  {row.kind === "headcount" && row.mobilePhone && (
                    <tr className="border-t border-dashed border-slate-100 bg-slate-50/40">
                      <td />
                      <td className="px-4 py-1.5 pl-8 text-xs text-slate-400">
                        <span className="mr-1 text-slate-300">↳</span>Mobile Phone Budget
                      </td>
                      <td className="px-4 py-1.5">
                        <Link to={`/requests/headcount/${row.data.id}`} className="text-slate-500 hover:underline">
                          Follow-on of {row.data.code} — {row.data.position}
                        </Link>
                      </td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5 text-slate-400">—</td>
                      <td className="px-4 py-1.5">
                        <StatusBadge stage={row.mobilePhone.stage} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}
    </div>
  );
}

// Who's currently holding up a request, resolved server-side from its stage
// + department (see backend's lib/pendingReviewers.ts) - only meaningful
// alongside a non-terminal StatusBadge, so it renders nothing when the list
// is empty (DRAFT, or already APPROVED/REJECTED/CANCELLED).
function PendingReviewers({ names }: { names?: string[] }) {
  if (!names || names.length === 0) return null;
  return <div className="mt-1 text-xs text-slate-500">Pending: {names.join(",")}</div>;
}
