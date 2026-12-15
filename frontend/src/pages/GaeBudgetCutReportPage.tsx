import { useQuery } from "@tanstack/react-query";
import { api2 } from "../api/client";
import { PageHeader } from "../components/PageHeader";
import { useFiscalYear } from "../lib/fiscalCycle";

// Budget Finalization & Upload's GAE Report - the Reports page's Main/Detailed
// GAE rows for the year being budgeted, from the GAE requests that reached the
// Budget Officer (pending review or finalized). Budget is the requested
// amount, Budget Cut the Budget Officer's cut, Revised Budget the difference.

interface CutRow {
  key: string;
  label: string;
  level: number;
  isTotal: boolean;
  budget: number;
  cut: number;
  revised: number;
}
interface GaeCutReport {
  fiscalYear: number;
  requestCount: number;
  main: CutRow[];
  detailed: CutRow[];
  unmapped: { costCenter: string; glAccount: string; budget: number; cut: number }[];
}

const fmt = (n: number) => (Math.abs(n) < 0.5 ? "—" : Math.round(n).toLocaleString(undefined, { maximumFractionDigits: 0 }));

function CutTable({ title, rows }: { title: string; rows: CutRow[] }) {
  return (
    <div className="max-w-full overflow-auto rounded-lg border border-emerald-200" style={{ width: 800 }}>
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col style={{ width: 320 }} />
          <col style={{ width: 160 }} />
          <col style={{ width: 160 }} />
          <col style={{ width: 160 }} />
        </colgroup>
        <thead className="bg-[#edf6f1] text-left text-xs text-[#164b33]">
          <tr>
            <th className="px-5 py-2">{title}</th>
            <th className="px-5 py-2 text-right">Budget</th>
            <th className="px-5 py-2 text-right">Budget Cut</th>
            <th className="px-5 py-2 text-right">Revised Budget</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className={`border-t border-slate-100 ${row.isTotal ? "bg-[#edf6f1] font-semibold text-[#164b33]" : ""}`}>
              <td className={`truncate px-5 py-1 ${row.level === 1 ? "pl-8" : ""}`} title={row.label}>
                {row.label}
              </td>
              <td className="px-5 py-1 text-right tabular-nums">{fmt(row.budget)}</td>
              <td className="px-5 py-1 text-right tabular-nums">{fmt(row.cut)}</td>
              <td className="px-5 py-1 text-right tabular-nums">{fmt(row.revised)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GaeBudgetCutReportPage() {
  const { targetYear } = useFiscalYear();
  const { data, isLoading, error } = useQuery({
    queryKey: ["reports", "gae-budget-cut-report", targetYear],
    queryFn: async () => (await api2.get<GaeCutReport>("/reports/gae-budget-cut-report", { params: { fiscalYear: targetYear } })).data,
  });

  return (
    <div className="space-y-4">
      <PageHeader subtitle={`GAE budget for ${targetYear}, from the GAE requests at Budget Officer review or already finalized. Budget Cuts are the ones entered on each request under Pending Requests.`} />
      {isLoading ? (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">Loading GAE report…</div>
      ) : error || !data ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">Could not load the GAE report.</div>
      ) : (
        <section className="space-y-4 rounded-lg border border-emerald-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2" style={{ maxWidth: 800 }}>
            <h2 className="text-base font-semibold text-slate-800">GAE Report</h2>
            <span className="text-xs text-slate-500">
              Full year {data.fiscalYear} · {data.requestCount.toLocaleString()} request{data.requestCount === 1 ? "" : "s"} · Amounts in PHP
            </span>
          </div>
          <CutTable title="Main Report" rows={data.main} />
          <h3 className="pt-2 text-sm font-semibold text-slate-800">Detailed Report</h3>
          <CutTable title="Detailed Report" rows={data.detailed} />
          {data.unmapped.length > 0 && (
            <p className="text-xs text-slate-500">
              Not in the CC-GL mapping (counted in TOTAL only):{" "}
              {data.unmapped.map((u) => `${u.costCenter} / ${u.glAccount} (${fmt(u.budget)})`).join(", ")}.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
