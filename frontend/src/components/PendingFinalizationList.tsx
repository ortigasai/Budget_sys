import { Fragment, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, requestLineDisplay, type BudgetRequest } from "../api/client";
import { useColumnFilters } from "../lib/useColumnFilters";
import { useTableSort } from "../lib/useTableSort";
import { ColumnFilterCell, FilterStatus } from "./ColumnFilters";
import { SortableHeader } from "./SortableHeader";
import { STAGE_LABELS } from "./StatusBadge";

interface ReasonCode {
  id: string;
  label: string;
}

const OVER_BUDGET_LABEL = "Over-budget / Requires Realignment";

const COLUMNS: { key: string; label: string; numeric?: boolean }[] = [
  { key: "category", label: "Expense Category" },
  { key: "item", label: "Expense Line Item" },
  { key: "ticket", label: "Ticket #" },
  { key: "requestor", label: "Requestor" },
  { key: "proposed", label: "Proposed", numeric: true },
  { key: "cut", label: "Budget Cut", numeric: true },
  { key: "net", label: "Net", numeric: true },
  { key: "flag", label: "Flag" },
];

function cellValue(r: BudgetRequest, key: string): string | number | null {
  switch (key) {
    case "category": return requestLineDisplay(r).category;
    case "item": return requestLineDisplay(r).name;
    case "ticket": return r.ticketNumber ?? null;
    case "requestor": return r.createdBy?.name ?? null;
    case "proposed": return r.proposedAmount;
    case "cut": return r.budgetCutAmount;
    case "net": return r.proposedAmount - r.budgetCutAmount;
    case "flag": return r.isOverBudget ? OVER_BUDGET_LABEL : null;
    default: return null;
  }
}

// SBU-batch categories (no owning centralized department) group by SBU instead.
const groupName = (r: BudgetRequest) => requestLineDisplay(r).ownerDepartmentName ?? (r.sbu ? `${r.sbu} SBU` : r.requestCategory);
const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });

// Every request awaiting Finalize & Upload in one table: a band per
// department / SBU, one row of filters for all of them, and the rows inside
// each band alphabetical by Expense Line Item until another header is clicked.
export function PendingFinalizationList({ requests, canEdit }: { requests: BudgetRequest[]; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const { data: reasonCodes = [] } = useQuery({
    queryKey: ["reason-codes"],
    queryFn: async () => (await api.get<ReasonCode[]>("/admin/reason-codes")).data,
  });

  const applyCut = useMutation({
    mutationFn: async ({ id, cutAmount }: { id: string; cutAmount: number }) => (await api.post(`/budget-requests/${id}/budget-cut`, { cutAmount })).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["step5-dashboard"] }),
  });

  // Note 11: one click now does both jobs (finalize + the mock SAP upload,
  // see workflowService.ts's finalizeAtStep5) - the row leaves this "awaiting
  // finalization" list immediately, so there's no persistent place left to
  // show anything "inline"; a short banner naming the ticket stands in. The
  // SAP upload is still a mock, so its generated document number isn't shown.
  const [lastFinalized, setLastFinalized] = useState<{ lineItemName: string } | null>(null);
  const finalize = useMutation({
    mutationFn: async (r: BudgetRequest) => (await api.post<BudgetRequest>(`/budget-requests/${r.id}/finalize`)).data,
    onSuccess: (_updated, r) => {
      setLastFinalized({ lineItemName: requestLineDisplay(r).name });
      queryClient.invalidateQueries({ queryKey: ["step5-dashboard"] });
    },
  });

  const [returning, setReturning] = useState<string | null>(null);
  const [targetStage, setTargetStage] = useState("");
  const [reasonCodeId, setReasonCodeId] = useState("");

  const returnRequest = useMutation({
    mutationFn: async (id: string) => (await api.post(`/budget-requests/${id}/return-to-stage`, { targetStage, reasonCodeId })).data,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["step5-dashboard"] });
      setReturning(null);
    },
  });

  const [group, setGroup] = useState("");
  const groupNames = useMemo(() => [...new Set(requests.map(groupName))].sort(byText), [requests]);
  // A department whose last request was just finalized is no longer a choice.
  const activeGroup = groupNames.includes(group) ? group : "";
  const inGroup = useMemo(
    () =>
      requests
        .filter((r) => !activeGroup || groupName(r) === activeGroup)
        .sort((a, b) => byText(requestLineDisplay(a).name, requestLineDisplay(b).name) || byText(a.ticketNumber ?? "", b.ticketNumber ?? "")),
    [requests, activeGroup],
  );
  const { filtered, filters, setFilter, clearFilters, activeCount } = useColumnFilters(inGroup, cellValue);
  const { sorted, sortKey, sortDir, toggle } = useTableSort(filtered, cellValue, "item");
  const grouped = groupNames.map((name) => [name, sorted.filter((r) => groupName(r) === name)] as const).filter(([, items]) => items.length > 0);

  return (
    <div className="space-y-3">
      {requests.length > 0 && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <label className="text-xs font-medium text-slate-600">
              Department / SBU
              <select className="mt-0.5 block w-72 max-w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm font-normal" value={activeGroup} onChange={(e) => setGroup(e.target.value)}>
                <option value="">All</option>
                {groupNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <FilterStatus
              count={sorted.length}
              total={requests.length}
              activeCount={activeCount + (activeGroup ? 1 : 0)}
              onClear={() => {
                clearFilters();
                setGroup("");
              }}
            />
          </div>
          <div className="max-h-[75vh] overflow-auto rounded-lg border border-slate-200 bg-white shadow-sm">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-emerald-50 text-left text-xs text-emerald-800 shadow-sm">
                <tr>
                  {COLUMNS.map((c) => (
                    <SortableHeader key={c.key} label={c.label} sortKey={c.key} activeKey={sortKey} dir={sortDir} onToggle={toggle} align={c.numeric ? "right" : "left"} className="whitespace-nowrap px-3 py-2" />
                  ))}
                  <th rowSpan={2} className="px-3 py-2 align-middle">Actions</th>
                </tr>
                <tr className="border-t border-emerald-100 bg-white">
                  {COLUMNS.map((c) => (
                    <ColumnFilterCell key={c.key} columnKey={c.key} label={c.label} numeric={c.numeric} filters={filters} onChange={setFilter} className="min-w-[6rem]" />
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.length === 0 && (
                  <tr>
                    <td colSpan={COLUMNS.length + 1} className="px-4 py-6 text-center text-sm text-slate-400">
                      No requests match the filters.
                    </td>
                  </tr>
                )}
                {grouped.map(([deptName, items]) => (
                  <Fragment key={deptName}>
                    <tr className="border-t border-slate-200 bg-slate-100">
                      <td colSpan={COLUMNS.length + 1} className="px-3 py-2 text-sm font-semibold text-emerald-800">
                        {deptName} <span className="font-normal text-slate-500">({items.length})</span>
                      </td>
                    </tr>
                    {items.map((r, i) => (
                      <tr key={r.id} className={`border-t border-slate-100 ${i % 2 === 1 ? "bg-slate-50/60" : ""}`}>
                        <td className="px-3 py-2 text-xs text-slate-600">{requestLineDisplay(r).category}</td>
                        <td className="px-3 py-2">
                          <Link to={`/requests/${r.id}`} className="font-medium text-emerald-800 hover:underline">
                            {requestLineDisplay(r).name}
                          </Link>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-500">{r.ticketNumber ?? "—"}</td>
                        <td className="px-3 py-2 text-xs text-slate-600">{r.createdBy?.name ?? "—"}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{money(r.proposedAmount)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          {canEdit && !r.uploadLineIds ? (
                            <input
                              type="number"
                              aria-label={`Budget Cut: ${requestLineDisplay(r).name}${r.ticketNumber ? ` (${r.ticketNumber})` : ""}`}
                              defaultValue={r.budgetCutAmount}
                              className="w-24 rounded border border-slate-300 px-1 py-0.5 text-right"
                              onBlur={(e) => {
                                const cutAmount = Number(e.target.value) || 0;
                                if (cutAmount !== r.budgetCutAmount) applyCut.mutate({ id: r.id, cutAmount });
                              }}
                            />
                          ) : (
                            money(r.budgetCutAmount)
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-700">{money(r.proposedAmount - r.budgetCutAmount)}</td>
                        <td className="px-3 py-2">{r.isOverBudget && <span className="inline-block rounded-md bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">{OVER_BUDGET_LABEL}</span>}</td>
                        <td className="px-3 py-2">
                          {canEdit ? (
                            <>
                              <div className="flex items-center gap-2 whitespace-nowrap">
                                <button onClick={() => finalize.mutate(r)} disabled={finalize.isPending} className="rounded-md bg-emerald-700 px-2 py-1 text-xs font-semibold text-white hover:bg-emerald-600 disabled:opacity-50">
                                  Finalize & Upload
                                </button>
                                <button
                                  onClick={() => {
                                    const opening = returning !== r.id;
                                    setReturning(opening ? r.id : null);
                                    // No earlier stage (its requestor skipped them all): Requestor is the only choice.
                                    if (opening) setTargetStage(r.returnTargets?.[0] ?? "REQUESTOR");
                                  }}
                                  className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
                                >
                                  Return…
                                </button>
                              </div>
                              {returning === r.id && (
                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                  <select className="rounded border border-slate-300 px-1 py-1 text-xs" value={targetStage} onChange={(e) => setTargetStage(e.target.value)}>
                                    {(r.returnTargets ?? []).map((stage) => (
                                      <option key={stage} value={stage}>
                                        {STAGE_LABELS[stage] ?? stage}
                                      </option>
                                    ))}
                                    <option value="REQUESTOR">Requestor</option>
                                  </select>
                                  <select className="rounded border border-slate-300 px-1 py-1 text-xs" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
                                    <option value="">— Reason —</option>
                                    {reasonCodes.map((rc) => (
                                      <option key={rc.id} value={rc.id}>
                                        {rc.label}
                                      </option>
                                    ))}
                                  </select>
                                  <button onClick={() => returnRequest.mutate(r.id)} disabled={!reasonCodeId || !targetStage} className="rounded bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                                    Confirm Return
                                  </button>
                                </div>
                              )}
                            </>
                          ) : (
                            <span className="text-xs text-slate-400">View only</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {requests.length === 0 && <div className="text-sm text-slate-500">No requests awaiting finalization.</div>}

      {lastFinalized && (
        <div className="inline-block rounded-full bg-emerald-100 px-3 py-1 text-sm font-medium text-emerald-800">
          Finalized "{lastFinalized.lineItemName}"
        </div>
      )}
    </div>
  );
}
