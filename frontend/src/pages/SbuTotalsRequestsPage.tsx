import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, SBU_OPTIONS } from "../api/client";
import { SBU_CATEGORY_LABELS } from "../components/CompanyTotalsWidget";
import { DataTable, type DataColumn } from "../components/DataTable";
import { PageHeader } from "../components/PageHeader";
import { SourceFileLink } from "../components/SourceFileLink";
import { STAGE_LABELS, StatusBadge } from "../components/StatusBadge";
import { useFiscalYear } from "../lib/fiscalCycle";

interface SbuRequestLine {
  id: string;
  ticketNumber: string | null;
  budgetCode: string | null;
  sbu: string | null;
  costCenter: string | null;
  costCenterName: string | null;
  glAccount: string | null;
  glAccountName: string | null;
  lineItem: string | null;
  proposedAmount: number;
  budgetCutAmount: number;
  currentStage: string;
  createdAt: string;
  requestedBy: string;
  // The uploaded template this line came from - null when there's none, or this user may not open it.
  bulkUploadBatch: { id: string; sourceFileRef: string } | null;
}
interface SbuTotalsRequests {
  fiscalYear: number;
  category: string;
  boardApproved: { sbu: string | null; amount: number }[];
  requests: SbuRequestLine[];
}

const peso = (n: number) => (n < 0 ? `(${Math.round(-n).toLocaleString()})` : Math.round(n).toLocaleString());
const SBU_LABELS = new Map<string, string>(SBU_OPTIONS.map((o) => [o.value, o.label]));
const sbuLabel = (sbu: string | null) => (sbu ? SBU_LABELS.get(sbu) ?? sbu : "No SBU");
const net = (r: SbuRequestLine) => r.proposedAmount - r.budgetCutAmount;
const isApproved = (r: SbuRequestLine) => r.currentStage === "APPROVED";

const STATUS_TABS = [
  { key: "", label: "Total Approved and Proposed" },
  { key: "review", label: "Proposed (in review)" },
  { key: "approved", label: "Approved" },
];

const COLUMNS: DataColumn<SbuRequestLine>[] = [
  { key: "sbu", label: "SBU", value: (r) => sbuLabel(r.sbu) },
  {
    key: "ticket",
    label: "Ticket #",
    value: (r) => r.ticketNumber,
    render: (r) => (
      <>
        {r.ticketNumber ?? "—"}
        {r.bulkUploadBatch && <SourceFileLink batch={r.bulkUploadBatch} />}
      </>
    ),
    className: "whitespace-nowrap text-slate-600",
  },
  {
    key: "budgetCode",
    label: "Budget Code",
    value: (r) => r.budgetCode,
    render: (r) => (
      <Link to={`/requests/${r.id}`} className="whitespace-nowrap font-medium text-emerald-800 hover:underline">
        {r.budgetCode ?? "View"}
      </Link>
    ),
  },
  { key: "costCenter", label: "Cost Center", value: (r) => r.costCenter },
  { key: "costCenterName", label: "Cost Center Name", value: (r) => r.costCenterName },
  { key: "glAccount", label: "GL Account", value: (r) => r.glAccount },
  { key: "glAccountName", label: "GL Account Name", value: (r) => r.glAccountName ?? r.lineItem },
  { key: "requestedBy", label: "Requested By", value: (r) => r.requestedBy },
  { key: "proposed", label: "Proposed", numeric: true, value: (r) => r.proposedAmount },
  { key: "cut", label: "Budget Cut", numeric: true, value: (r) => r.budgetCutAmount, render: (r) => (r.budgetCutAmount ? peso(r.budgetCutAmount) : "—") },
  { key: "net", label: "Net Amount", numeric: true, value: net, className: "font-medium text-emerald-800" },
  {
    key: "stage",
    label: "Stage",
    value: (r) => STAGE_LABELS[r.currentStage] ?? r.currentStage,
    render: (r) => <StatusBadge stage={r.currentStage} className="inline-block rounded-2xl leading-snug" />,
  },
];

// Drill-down behind one row of the Home page's SBU Budget table:
// ?category=DOE|COMMISSION|... with optional &status=review|approved and
// &sbu=. A per-SBU summary (click an SBU to show only its lines), then every
// request line that makes up the number.
export function SbuTotalsRequestsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { targetYear } = useFiscalYear();
  const fiscalYear = Number(searchParams.get("fiscalYear") ?? targetYear);
  const category = searchParams.get("category") ?? "DOE";
  const status = searchParams.get("status") ?? "";
  const sbu = searchParams.get("sbu");
  const label = SBU_CATEGORY_LABELS[category] ?? category;
  const setParam = (key: string, value: string | null) =>
    setSearchParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true }
    );

  const { data, isLoading, isError } = useQuery({
    queryKey: ["dashboard", "totals", fiscalYear, "sbu-requests", category],
    queryFn: async () => (await api.get<SbuTotalsRequests>("/dashboard/totals/sbu-requests", { params: { fiscalYear, category } })).data,
  });

  const summary = useMemo(() => {
    if (!data) return [];
    const keys = [...new Set([...data.boardApproved.map((b) => b.sbu ?? ""), ...data.requests.map((r) => r.sbu ?? "")])].sort((a, b) => sbuLabel(a || null).localeCompare(sbuLabel(b || null)));
    return keys.map((key) => {
      const lines = data.requests.filter((r) => (r.sbu ?? "") === key);
      const sum = (list: SbuRequestLine[]) => list.reduce((s, r) => s + net(r), 0);
      const board = data.boardApproved.find((b) => (b.sbu ?? "") === key)?.amount ?? null;
      const approved = sum(lines.filter(isApproved));
      const proposed = sum(lines.filter((r) => !isApproved(r)));
      return { key: key || "NONE", label: sbuLabel(key || null), board, approved, proposed, available: (board ?? 0) - approved - proposed, count: lines.length };
    });
  }, [data]);
  const total = (pick: (s: (typeof summary)[number]) => number) => summary.reduce((s, r) => s + pick(r), 0);

  const rows = useMemo(
    () => (data?.requests ?? []).filter((r) => (!sbu || (r.sbu ?? "NONE") === sbu) && (status === "review" ? !isApproved(r) : status === "approved" ? isApproved(r) : true)),
    [data, sbu, status]
  );
  const statusLabel = STATUS_TABS.find((t) => t.key === status)?.label ?? STATUS_TABS[0].label;
  const shownSbu = sbu ? sbuLabel(sbu === "NONE" ? null : sbu) : null;

  return (
    <div className="space-y-4">
      <PageHeader
        subtitle={
          <>
            <span className="font-medium text-slate-700">
              {fiscalYear} {label}
            </span>{" "}
            — approved and proposed requests of all SBUs
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Link to="/phase1" className="mr-2 font-medium text-emerald-700 hover:underline">
          ← Home
        </Link>
        {Object.entries(SBU_CATEGORY_LABELS).map(([key, name]) => (
          <Link
            key={key}
            to={`/dashboard/totals/sbu-requests?fiscalYear=${fiscalYear}&category=${key}`}
            className={`rounded-full border px-3 py-1 font-medium ${key === category ? "border-emerald-700 bg-emerald-700 text-white" : "border-emerald-200 bg-white text-emerald-800 hover:bg-emerald-50"}`}
          >
            {name}
          </Link>
        ))}
      </div>

      {isLoading ? (
        <div className="text-sm text-slate-400">Loading…</div>
      ) : isError || !data ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">The details couldn't be loaded. Please refresh the page.</div>
      ) : (
        <>
          <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="mb-2 text-sm font-semibold text-slate-700">Summary by SBU</h2>
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">SBU</th>
                    <th className="px-3 py-2 text-right font-semibold">{fiscalYear} Board-Approved</th>
                    <th className="px-3 py-2 text-right font-semibold">Approved</th>
                    <th className="px-3 py-2 text-right font-semibold">Proposed (in review)</th>
                    <th className="px-3 py-2 text-right font-semibold">Total Approved and Proposed</th>
                    <th className="px-3 py-2 text-right font-semibold">Available</th>
                    <th className="px-3 py-2 text-right font-semibold"># Requests</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-3 py-4 text-center text-slate-400">
                        No Board-Approved Budget or requests yet.
                      </td>
                    </tr>
                  )}
                  {summary.map((s) => (
                    <tr key={s.key} className={`border-t border-slate-100 ${sbu === s.key ? "bg-emerald-50" : ""}`}>
                      <td className="px-3 py-2">
                        {s.count > 0 ? (
                          <button type="button" onClick={() => setParam("sbu", sbu === s.key ? null : s.key)} className="font-medium text-emerald-800 hover:underline" title={sbu === s.key ? "Show all SBUs" : `Show only ${s.label}`}>
                            {s.label}
                          </button>
                        ) : (
                          <span className="text-slate-600">{s.label}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{s.board === null ? "Not set" : peso(s.board)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(s.approved)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-amber-800">{peso(s.proposed)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-blue-800">{peso(s.approved + s.proposed)}</td>
                      <td className={`px-3 py-2 text-right font-semibold tabular-nums ${s.available < 0 ? "text-red-700" : "text-emerald-800"}`}>{peso(s.available)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-600">{s.count.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
                {summary.length > 0 && (
                  <tfoot>
                    <tr className="border-t border-slate-200 bg-slate-50 font-semibold text-slate-800">
                      <td className="px-3 py-2">Total</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(total((s) => s.board ?? 0))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(total((s) => s.approved))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(total((s) => s.proposed))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(total((s) => s.approved + s.proposed))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{peso(total((s) => s.available))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{total((s) => s.count).toLocaleString()}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="mb-2 text-sm font-semibold text-slate-700">Requests</h2>
            <DataTable
              key={category}
              rows={rows}
              columns={COLUMNS}
              rowKey={(r) => r.id}
              exportName={`${category} Requests ${fiscalYear}${shownSbu ? ` - ${shownSbu}` : ""}`}
              exportTitle={`${fiscalYear} ${label} — ${statusLabel}${shownSbu ? ` — ${shownSbu}` : ""}`}
              totals={["proposed", "cut", "net"]}
              emptyText="No requests to show."
              toolbar={
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {STATUS_TABS.map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => setParam("status", t.key || null)}
                      className={`rounded-md border px-3 py-1.5 font-medium ${status === t.key ? "border-emerald-700 bg-emerald-50 text-emerald-800" : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"}`}
                    >
                      {t.label}
                    </button>
                  ))}
                  {shownSbu && (
                    <button type="button" onClick={() => setParam("sbu", null)} className="rounded-full bg-emerald-100 px-3 py-1 font-medium text-emerald-800 hover:bg-emerald-200" title="Show all SBUs">
                      {shownSbu} ×
                    </button>
                  )}
                </div>
              }
            />
            <p className="mt-2 text-[11px] leading-snug text-slate-500">Drafts, returned, disapproved and cancelled requests aren't counted. Each line of an uploaded template is its own request; lines with the same Ticket # came from the same upload. Click a Budget Code to open the request.</p>
          </section>
        </>
      )}
    </div>
  );
}
