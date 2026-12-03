import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, downloadFile } from "../api/client";
import { PageHeader } from "../components/PageHeader";
import { type PoolConsumingRequest } from "../components/PortalRequestsList";
import { ColumnFilterCell, FilterStatus } from "../components/ColumnFilters";
import { SortableHeader } from "../components/SortableHeader";
import { STAGE_LABELS, StatusBadge } from "../components/StatusBadge";
import { useColumnFilters } from "../lib/useColumnFilters";
import { useTableSort } from "../lib/useTableSort";
import { useFiscalYear } from "../lib/fiscalCycle";

type TotalsCategory = "GAE" | "NPC";

interface TotalsRequests {
  fiscalYear: number;
  category: TotalsCategory;
  groups: { department: { id: string; name: string }; total: number; requests: (PoolConsumingRequest & { ticketNumber?: string | null })[] }[];
}

interface Row {
  id: string;
  group: string;
  ticket: string;
  item: string;
  origin: string;
  requestedBy: string;
  stage: string;
  stageLabel: string;
  amount: number;
  justification: string;
}

const peso = (n: number) => Math.round(n).toLocaleString();

const COPY: Record<TotalsCategory, { title: string; grouping: string; groupHeader: string; groupNoun: string; empty: string; itemHeader: string }> = {
  GAE: {
    title: "GAE Portal Approved and Pending Requests",
    grouping: "all centralized departments; the Centralized Department column is the department that owns the expense line item",
    groupHeader: "Centralized Department",
    groupNoun: "department",
    empty: "No GAE requests are currently consuming any department's pool.",
    itemHeader: "Expense Line Item",
  },
  NPC: {
    title: "NPC Approved and Proposed Requests",
    grouping: "all NPC SBUs",
    groupHeader: "NPC SBU",
    groupNoun: "SBU",
    empty: "No NPC requests have been submitted yet.",
    itemHeader: "Project Title",
  },
};

// Drill-downs behind the Budget Officer Home page's request tiles, one
// category per page (?category=GAE|NPC, GAE by default), as one table with a
// filter box and sort on every column and a Subtotal of the rows shown:
//   - GAE "Portal Approved and Pending Requests": every GAE request consuming
//     a centralized department's pool, by the line item's owning department.
//   - NPC "Total Approved and Proposed": every counted NPC request, by SBU.
export function TotalPortalRequestsPage() {
  const [searchParams] = useSearchParams();
  const { targetYear } = useFiscalYear();
  const fiscalYear = Number(searchParams.get("fiscalYear") ?? targetYear);
  const category: TotalsCategory = searchParams.get("category") === "NPC" ? "NPC" : "GAE";
  const copy = COPY[category];

  const { data, isLoading } = useQuery({
    queryKey: ["dashboard", "totals", fiscalYear, "requests", category],
    queryFn: async () => (await api.get<TotalsRequests>("/dashboard/totals/requests", { params: { fiscalYear, category } })).data,
  });
  const groups = data?.groups ?? [];
  const grandTotal = groups.reduce((s, g) => s + g.total, 0);

  const rows = useMemo<Row[]>(
    () =>
      groups.flatMap((g) =>
        g.requests.map((r) => ({
          id: r.id,
          group: g.department.name,
          ticket: r.ticketNumber ?? "",
          item: r.expenseLineItem.name,
          origin: r.department.name,
          requestedBy: r.createdBy.name,
          stage: r.currentStage,
          stageLabel: STAGE_LABELS[r.currentStage] ?? r.currentStage,
          amount: Math.max(0, r.proposedAmount - r.budgetCutAmount),
          justification: r.businessJustification ?? "",
        }))
      ),
    [groups]
  );

  const columns = [
    { key: "group", label: copy.groupHeader, width: "13%" },
    { key: "ticket", label: "Ticket #", width: "8%" },
    { key: "item", label: copy.itemHeader, width: "14%" },
    { key: "origin", label: "Originating Department", width: "13%" },
    { key: "requestedBy", label: "Requested By", width: "11%" },
    { key: "stage", label: "Stage", width: "13%" },
    { key: "amount", label: "Amount", width: "9%", numeric: true },
    { key: "justification", label: "Justification" },
  ];

  const getValue = useCallback((row: Row, key: string) => (key === "stage" ? row.stageLabel : (row[key as keyof Row] as string | number)), []);
  const { filtered, filters, setFilter, clearFilters, activeCount } = useColumnFilters(rows, getValue);
  const { sorted, sortKey, sortDir, toggle } = useTableSort(filtered, getValue);
  const subtotal = filtered.reduce((s, r) => s + r.amount, 0);
  const amountIndex = columns.findIndex((c) => c.key === "amount");

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <PageHeader
        subtitle={
          <>
            <span className="font-medium text-slate-700">
              {fiscalYear} {copy.title}
            </span>{" "}
            — {copy.grouping}
          </>
        }
      />
      {isLoading ? (
        <div className="text-sm text-slate-400">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">{copy.empty}</div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
            <div>
              <span className="font-bold">{peso(grandTotal)}</span> across {rows.length} request{rows.length === 1 ? "" : "s"} in {groups.length} {copy.groupNoun}
              {groups.length === 1 ? "" : "s"}, net of budget cuts. Drafts, returned, disapproved and cancelled requests are not counted.
            </div>
            <div className="flex items-center gap-2">
              {exportError && <span className="text-xs text-red-600">{exportError}</span>}
              <button
                type="button"
                disabled={exporting}
                onClick={async () => {
                  setExporting(true);
                  setExportError(null);
                  try {
                    await downloadFile(`/dashboard/totals/requests/export?fiscalYear=${fiscalYear}&category=${category}`, `${category} Requests ${fiscalYear}.xlsx`);
                  } catch {
                    setExportError("Failed to export.");
                  } finally {
                    setExporting(false);
                  }
                }}
                className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
              >
                {exporting ? "Exporting…" : "Export to Excel"}
              </button>
            </div>
          </div>

          <div>
            <FilterStatus count={filtered.length} total={rows.length} activeCount={activeCount} onClear={clearFilters} />
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white shadow-sm">
              <table className="w-full min-w-[1100px] table-fixed text-sm">
                <colgroup>
                  {columns.map((c) => (
                    <col key={c.key} style={c.width ? { width: c.width } : undefined} />
                  ))}
                  <col style={{ width: "4%" }} />
                </colgroup>
                <thead className="text-xs tracking-wide">
                  {/* Subtotal of the rows currently shown (follows the filters). */}
                  <tr className="bg-blue-50 text-blue-900">
                    <th colSpan={amountIndex} className="px-3 py-2 text-left font-semibold">
                      Subtotal{activeCount > 0 ? ` (${filtered.length} of ${rows.length} requests shown)` : ` (${rows.length} requests)`}
                    </th>
                    <th className="whitespace-nowrap px-3 py-2 text-right text-sm font-bold">{peso(subtotal)}</th>
                    <th colSpan={columns.length - amountIndex} />
                  </tr>
                  <tr className="border-t border-slate-200 bg-emerald-50 text-emerald-800">
                    {columns.map((c) => (
                      <SortableHeader
                        key={c.key}
                        label={c.label}
                        sortKey={c.key}
                        activeKey={sortKey}
                        dir={sortDir}
                        onToggle={toggle}
                        align={c.numeric ? "right" : "left"}
                        className="px-3 py-2"
                      />
                    ))}
                    <th className="px-3 py-2" />
                  </tr>
                  <tr className="border-t border-emerald-100 bg-white">
                    {columns.map((c) => (
                      <ColumnFilterCell key={c.key} columnKey={c.key} label={c.label} numeric={c.numeric} filters={filters} onChange={setFilter} />
                    ))}
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {sorted.length === 0 ? (
                    <tr>
                      <td colSpan={columns.length + 1} className="px-3 py-6 text-center text-sm text-slate-400">
                        No requests match the filters.
                      </td>
                    </tr>
                  ) : (
                    sorted.map((r) => (
                      <tr key={r.id} className="border-t border-slate-100 align-top hover:bg-slate-50">
                        <td className="break-words px-3 py-2">{r.group}</td>
                        <td className="break-words px-3 py-2 font-mono text-xs text-slate-600">{r.ticket || "—"}</td>
                        <td className="break-words px-3 py-2">{r.item}</td>
                        <td className="break-words px-3 py-2">{r.origin}</td>
                        <td className="break-words px-3 py-2">{r.requestedBy}</td>
                        <td className="px-3 py-2">
                          {/* Long stage names wrap inside the pill instead of
                              spilling into the Amount column. */}
                          <StatusBadge stage={r.stage} className="inline-block rounded-2xl leading-snug" />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right font-medium">{peso(r.amount)}</td>
                        <td className="truncate px-3 py-2 text-slate-500" title={r.justification}>
                          {r.justification}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          <Link to={`/requests/${r.id}`} className="text-xs font-medium text-emerald-700 hover:underline">
                            View
                          </Link>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
