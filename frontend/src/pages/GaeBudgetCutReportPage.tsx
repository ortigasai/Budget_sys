import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api2 } from "../api/client";
import { PageHeader } from "../components/PageHeader";
import { useFiscalYear } from "../lib/fiscalCycle";

// Budget Finalization & Upload's GAE Report - the Reports page's Main/Detailed
// GAE rows for the year being budgeted, from the GAE requests that reached the
// Budget Officer (pending review or finalized). Budget is the requested
// amount, Budget Cut the Budget Officer's cut, Revised Budget the difference.
// Primary Comparison sets the Revised Budget against the current year's
// Actual (year to date) or Forecast (full-year estimate), same figures as the
// Reports page's GAE Report.

interface CutRow {
  key: string;
  label: string;
  level: number;
  isTotal: boolean;
  budget: number;
  cut: number;
  revised: number;
  actual: number;
  forecast: number;
}
interface GaeCutReport {
  fiscalYear: number;
  comparisonYear: number;
  asOfMonth: number;
  requestCount: number;
  main: CutRow[];
  detailed: CutRow[];
  unmapped: { costCenter: string; glAccount: string; budget: number; cut: number }[];
}

type Comparison = "actual" | "forecast";
const COMPARISON_OPTIONS: { value: Comparison; label: string }[] = [
  { value: "actual", label: "Budget vs Actual" },
  { value: "forecast", label: "Budget vs Forecast" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LABEL_COL = 300;
const DATA_COL = 150;
const DATA_COLS = 6;

const fmt = (n: number) => (Math.abs(n) < 0.5 ? "—" : Math.round(n).toLocaleString(undefined, { maximumFractionDigits: 0 }));
const pct = (variance: number, base: number) => (Math.abs(base) < 0.5 ? "—" : `${((variance / Math.abs(base)) * 100).toFixed(1)}%`);

function CutTable({ title, rows, comparison, budgetLabel, compareLabel }: { title: string; rows: CutRow[]; comparison: Comparison; budgetLabel: string; compareLabel: string }) {
  return (
    <div className="max-w-full overflow-auto rounded-lg border border-emerald-200" style={{ width: LABEL_COL + DATA_COLS * DATA_COL }}>
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col style={{ width: LABEL_COL }} />
          {Array.from({ length: DATA_COLS }, (_, i) => (
            <col key={i} style={{ width: DATA_COL }} />
          ))}
        </colgroup>
        <thead className="bg-[#edf6f1] text-left text-xs text-[#164b33]">
          <tr>
            <th className="px-5 py-2">{title}</th>
            <th className="px-4 py-2 text-right">Budget {budgetLabel}</th>
            <th className="px-4 py-2 text-right">Budget Cut</th>
            <th className="px-4 py-2 text-right">Revised Budget {budgetLabel}</th>
            <th className="px-4 py-2 text-right">{compareLabel}</th>
            <th className="px-4 py-2 text-right">Variance</th>
            <th className="px-4 py-2 text-right">Variance %</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const compare = row[comparison];
            const variance = row.revised - compare;
            return (
              <tr key={row.key} className={`border-t border-slate-100 ${row.isTotal ? "bg-[#edf6f1] font-semibold text-[#164b33]" : ""}`}>
                <td className={`truncate px-5 py-1 ${row.level === 1 ? "pl-8" : ""}`} title={row.label}>
                  {row.label}
                </td>
                <td className="px-4 py-1 text-right tabular-nums">{fmt(row.budget)}</td>
                <td className="px-4 py-1 text-right tabular-nums">{fmt(row.cut)}</td>
                <td className="px-4 py-1 text-right tabular-nums">{fmt(row.revised)}</td>
                <td className="px-4 py-1 text-right tabular-nums">{fmt(compare)}</td>
                <td className="px-4 py-1 text-right tabular-nums">{fmt(variance)}</td>
                <td className="px-4 py-1 text-right tabular-nums">{pct(variance, compare)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function GaeBudgetCutReportPage() {
  const { targetYear } = useFiscalYear();
  const [comparison, setComparison] = useState<Comparison>("actual");
  const { data, isLoading, error } = useQuery({
    queryKey: ["reports", "gae-budget-cut-report", targetYear],
    queryFn: async () => (await api2.get<GaeCutReport>("/reports/gae-budget-cut-report", { params: { fiscalYear: targetYear } })).data,
  });

  const compareLabel = data
    ? comparison === "actual"
      ? `Actual ${data.comparisonYear}${data.asOfMonth > 0 && data.asOfMonth < 12 ? ` (Jan–${MONTHS[data.asOfMonth - 1]})` : ""}`
      : `Forecast ${data.comparisonYear}`
    : "";

  return (
    <div className="space-y-4">
      <PageHeader
        subtitle={`GAE budget for ${targetYear}, from the GAE requests at Budget Officer review or already finalized. Budget Cuts are the ones entered on each request under Pending Requests. Actual and Forecast are ${targetYear - 1}'s, as on the Reports page's GAE Report.`}
      />
      <div className="w-64">
        <label className="block text-xs font-medium text-slate-600">Primary Comparison</label>
        <select className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1.5 text-sm" value={comparison} onChange={(e) => setComparison(e.target.value as Comparison)}>
          {COMPARISON_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      {isLoading ? (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">Loading GAE report…</div>
      ) : error || !data ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">Could not load the GAE report.</div>
      ) : (
        <section className="space-y-4 rounded-lg border border-emerald-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2" style={{ maxWidth: LABEL_COL + DATA_COLS * DATA_COL }}>
            <h2 className="text-base font-semibold text-slate-800">GAE Report</h2>
            <span className="text-xs text-slate-500">
              Budget {data.fiscalYear} vs {compareLabel} · {data.requestCount.toLocaleString()} request{data.requestCount === 1 ? "" : "s"} · Amounts in PHP
            </span>
          </div>
          <CutTable title="Main Report" rows={data.main} comparison={comparison} budgetLabel={String(data.fiscalYear)} compareLabel={compareLabel} />
          <h3 className="pt-2 text-sm font-semibold text-slate-800">Detailed Report</h3>
          <CutTable title="Detailed Report" rows={data.detailed} comparison={comparison} budgetLabel={String(data.fiscalYear)} compareLabel={compareLabel} />
          <p className="text-xs text-slate-500">Variance is Revised Budget less {comparison === "actual" ? "Actual" : "Forecast"}; Variance % is that over {comparison === "actual" ? "Actual" : "Forecast"}.</p>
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
