import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api2 } from "../api/client";
import { PageHeader } from "../components/PageHeader";
import { useFiscalYear } from "../lib/fiscalCycle";

// Budget Finalization & Upload's GAE Report - the Reports page's Main/Detailed
// GAE rows for the year being budgeted, from the GAE requests that reached the
// Budget Officer (pending review or finalized). Budget is the requested
// amount, Budget Cut the Budget Officer's cuts on the requests, Additional
// Budget Cut what the Budget Officer types on the report line itself (saved
// with the report only, no request changes), and Revised Budget what is left.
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
  additionalCut: number;
  editable: boolean;
  enteredIn: "main" | "detailed" | null;
  revised: number;
  actual: number;
  forecast: number;
}
interface GaeCutReport {
  fiscalYear: number;
  comparisonYear: number;
  asOfMonth: number;
  requestCount: number;
  canEdit: boolean;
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
const DATA_COLS = 7;

const fmt = (n: number) => (Math.abs(n) < 0.5 ? "—" : Math.round(n).toLocaleString(undefined, { maximumFractionDigits: 0 }));
const pct = (variance: number, base: number) => (Math.abs(base) < 0.5 ? "—" : `${((variance / Math.abs(base)) * 100).toFixed(1)}%`);

// One line's Additional Budget Cut. Saves on Enter or on leaving the field;
// Escape puts the saved amount back. A line already cut in the other table keeps
// its box, greyed out, with the reason on hover.
function AdditionalCutCell({ row, canEdit, onSave }: { row: CutRow; canEdit: boolean; onSave: (row: CutRow, amount: number) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const other = row.enteredIn === "main" ? "Main Report" : row.enteredIn === "detailed" ? "Detailed Report" : null;
  if (!canEdit || row.isTotal) return <span title={other ? `Entered in the ${other}` : undefined}>{fmt(row.additionalCut)}</span>;
  if (!row.editable) {
    return (
      <input
        type="text"
        readOnly
        tabIndex={-1}
        aria-label={`Additional Budget Cut: ${row.label}`}
        title={`Entered in the ${other}. Clear it there to enter it here.`}
        className="w-full cursor-not-allowed rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-right text-sm tabular-nums text-slate-500 focus:outline-none"
        value={fmt(row.additionalCut)}
      />
    );
  }
  const commit = async () => {
    if (draft === null) return;
    const amount = Number(draft.replace(/,/g, "")) || 0;
    if (Math.abs(amount - row.additionalCut) >= 0.005) {
      setSaving(true);
      await onSave(row, amount);
      setSaving(false);
    }
    setDraft(null);
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={`Additional Budget Cut: ${row.label}`}
      placeholder="0"
      disabled={saving}
      className="w-full rounded border border-slate-300 bg-amber-50/60 px-2 py-0.5 text-right text-sm tabular-nums focus:border-emerald-500 focus:bg-white focus:outline-none disabled:opacity-60"
      value={draft ?? (row.additionalCut ? Math.round(row.additionalCut).toLocaleString() : "")}
      onFocus={(e) => {
        setDraft(row.additionalCut ? String(row.additionalCut) : "");
        const input = e.target;
        requestAnimationFrame(() => input.select());
      }}
      onChange={(e) => setDraft(e.target.value.replace(/[^0-9.,]/g, ""))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setDraft(null);
      }}
    />
  );
}

function CutTable({
  title,
  rows,
  comparison,
  budgetLabel,
  compareLabel,
  canEdit,
  onSave,
}: {
  title: string;
  rows: CutRow[];
  comparison: Comparison;
  budgetLabel: string;
  compareLabel: string;
  canEdit: boolean;
  onSave: (row: CutRow, amount: number) => Promise<unknown>;
}) {
  return (
    <div className="max-w-full overflow-auto rounded-lg border border-emerald-200" style={{ width: LABEL_COL + DATA_COLS * DATA_COL + 2 /* borders */ }}>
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
            <th className="px-4 py-2 text-right">Additional Budget Cut</th>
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
                <td className={`py-1 text-right tabular-nums ${canEdit && !row.isTotal ? "px-2" : "px-4"}`}>
                  <AdditionalCutCell row={row} canEdit={canEdit} onSave={onSave} />
                </td>
                <td className={`px-4 py-1 text-right tabular-nums ${row.revised <= -0.5 ? "text-red-700" : ""}`} title={row.revised <= -0.5 ? "The cuts are more than this line's budget" : undefined}>
                  {fmt(row.revised)}
                </td>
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
  const queryClient = useQueryClient();
  const [comparison, setComparison] = useState<Comparison>("actual");
  const queryKey = ["reports", "gae-budget-cut-report", targetYear];
  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: async () => (await api2.get<GaeCutReport>("/reports/gae-budget-cut-report", { params: { fiscalYear: targetYear } })).data,
  });

  const [saveError, setSaveError] = useState<string | null>(null);
  const saveCut = useMutation({
    // One save at a time, so going quickly from line to line always ends on
    // the report that has every amount.
    scope: { id: "gae-additional-budget-cut" },
    mutationFn: async ({ rowKey, amount }: { rowKey: string; amount: number }) =>
      (await api2.post<GaeCutReport>("/reports/gae-budget-cut-report/additional-cut", { fiscalYear: targetYear, rowKey, amount })).data,
    onMutate: () => setSaveError(null),
    onSuccess: (report) => queryClient.setQueryData(queryKey, report),
    onError: (err: any) => {
      const detail = err.response?.data?.detail;
      setSaveError(typeof detail === "string" ? detail : "Could not save the Additional Budget Cut. Please try again.");
    },
  });
  const tableProps = {
    canEdit: !!data?.canEdit,
    onSave: (row: CutRow, amount: number) => saveCut.mutateAsync({ rowKey: row.key, amount }).catch(() => undefined),
  };

  const compareLabel = data
    ? comparison === "actual"
      ? `Actual ${data.comparisonYear}${data.asOfMonth > 0 && data.asOfMonth < 12 ? ` (Jan–${MONTHS[data.asOfMonth - 1]})` : ""}`
      : `Forecast ${data.comparisonYear}`
    : "";

  return (
    <div className="space-y-4">
      <PageHeader
        subtitle={`GAE budget for ${targetYear}, from the GAE requests at Budget Officer review or already finalized. Budget Cuts are the ones entered on each request under Pending Requests; Additional Budget Cuts are entered here per line and only change this report. Actual and Forecast are ${targetYear - 1}'s, as on the Reports page's GAE Report.`}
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
          {saveError && <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{saveError}</div>}
          <CutTable title="Main Report" rows={data.main} comparison={comparison} budgetLabel={String(data.fiscalYear)} compareLabel={compareLabel} {...tableProps} />
          <h3 className="pt-2 text-sm font-semibold text-slate-800">Detailed Report</h3>
          <CutTable title="Detailed Report" rows={data.detailed} comparison={comparison} budgetLabel={String(data.fiscalYear)} compareLabel={compareLabel} {...tableProps} />
          {data.canEdit && (
            <p className="text-xs text-slate-500">
              Additional Budget Cut saves when you press Enter or leave the field. A Revised Budget in red means the cuts are more than the line's budget. For a line that the Detailed Report breaks down (Salaries, Employee Benefits, Professional Fees, Contracted Services, Others), enter it either
              in the Main Report or on its detailed lines — the other table's fields are then greyed out until you clear it.
            </p>
          )}
          <p className="text-xs text-slate-500">Revised Budget is Budget less Budget Cut and Additional Budget Cut. Variance is Revised Budget less {comparison === "actual" ? "Actual" : "Forecast"}; Variance % is that over {comparison === "actual" ? "Actual" : "Forecast"}.</p>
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
