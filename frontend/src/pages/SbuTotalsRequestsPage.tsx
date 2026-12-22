import { useMemo, useState } from "react";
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
  // The upload this line came from (null for a line entered on its own).
  uploadId: string | null;
  // The uploaded template this line came from - null when there's none, or this user may not open it.
  bulkUploadBatch: { id: string; sourceFileRef: string } | null;
}
// A row of the Requests table: a request entered on its own, or one upload
// (its lines at one stage) shown as a single row with the lines behind it.
type RequestRow = SbuRequestLine & { lines?: SbuRequestLine[] };

const byCode = (a: SbuRequestLine, b: SbuRequestLine) => (a.budgetCode ?? "").localeCompare(b.budgetCode ?? "", undefined, { numeric: true });

// One row per upload and stage, in the order its first line appears.
function groupUploads(lines: SbuRequestLine[]): RequestRow[] {
  const groups = new Map<string, SbuRequestLine[]>();
  const out: (RequestRow | string)[] = [];
  for (const l of lines) {
    if (!l.uploadId) {
      out.push(l);
      continue;
    }
    const key = `${l.uploadId}|${l.currentStage}`;
    if (!groups.has(key)) {
      groups.set(key, []);
      out.push(key);
    }
    groups.get(key)!.push(l);
  }
  return out.map((item) => {
    if (typeof item !== "string") return item;
    const group = groups.get(item)!.sort(byCode);
    if (group.length === 1) return group[0];
    const codes = group.map((l) => l.budgetCode).filter(Boolean);
    return {
      ...group[0],
      id: `upload:${item}`,
      budgetCode: codes.length > 1 ? `${codes[0]} – ${codes[codes.length - 1]}` : (codes[0] ?? null),
      costCenter: null,
      costCenterName: null,
      glAccount: null,
      glAccountName: null,
      lineItem: null,
      proposedAmount: group.reduce((s, l) => s + l.proposedAmount, 0),
      budgetCutAmount: group.reduce((s, l) => s + l.budgetCutAmount, 0),
      lines: group,
    };
  });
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
const lineCount = (r: RequestRow) => `Upload Template (${r.lines!.length.toLocaleString()} CC-GL lines)`;
const isApproved = (r: SbuRequestLine) => r.currentStage === "APPROVED";

const STATUS_TABS = [
  { key: "", label: "Total Approved and Proposed" },
  { key: "review", label: "Proposed (in review)" },
  { key: "approved", label: "Approved" },
];

// open / toggleOpen: which upload rows show their CC-GL lines.
const columnsFor = (open: Set<string>, toggleOpen: (id: string) => void): DataColumn<RequestRow>[] => [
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
    render: (r) =>
      r.lines ? (
        <span className="whitespace-nowrap font-medium text-slate-700">{r.budgetCode ?? "—"}</span>
      ) : (
        <Link to={`/requests/${r.id}`} className="whitespace-nowrap font-medium text-emerald-800 hover:underline">
          {r.budgetCode ?? "View"}
        </Link>
      ),
  },
  {
    key: "costCenter",
    label: "Cost Center",
    value: (r) => (r.lines ? lineCount(r) : r.costCenter),
    render: (r) =>
      r.lines ? (
        <button type="button" onClick={() => toggleOpen(r.id)} className="text-left font-medium text-emerald-800 hover:underline">
          {lineCount(r)}
          <span className="block text-xs font-normal text-emerald-700">{open.has(r.id) ? "▾ Hide lines" : "▸ Show lines"}</span>
        </button>
      ) : (
        r.costCenter
      ),
  },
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
      const requestCount = groupUploads(lines).length;
      const sum = (list: SbuRequestLine[]) => list.reduce((s, r) => s + net(r), 0);
      const board = data.boardApproved.find((b) => (b.sbu ?? "") === key)?.amount ?? null;
      const approved = sum(lines.filter(isApproved));
      const proposed = sum(lines.filter((r) => !isApproved(r)));
      return { key: key || "NONE", label: sbuLabel(key || null), board, approved, proposed, available: (board ?? 0) - approved - proposed, count: requestCount };
    });
  }, [data]);
  const total = (pick: (s: (typeof summary)[number]) => number) => summary.reduce((s, r) => s + pick(r), 0);

  const rows = useMemo(
    () => groupUploads((data?.requests ?? []).filter((r) => (!sbu || (r.sbu ?? "NONE") === sbu) && (status === "review" ? !isApproved(r) : status === "approved" ? isApproved(r) : true))),
    [data, sbu, status]
  );
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggleOpen = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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
              columns={columnsFor(open, toggleOpen)}
              rowKey={(r) => r.id}
              exportName={`${category} Requests ${fiscalYear}${shownSbu ? ` - ${shownSbu}` : ""}`}
              exportTitle={`${fiscalYear} ${label} — ${statusLabel}${shownSbu ? ` — ${shownSbu}` : ""}`}
              totals={["proposed", "cut", "net"]}
              emptyText="No requests to show."
              expanded={(r) => (r.lines && open.has(r.id) ? <UploadLines lines={r.lines} /> : null)}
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
            <p className="mt-2 text-[11px] leading-snug text-slate-500">Drafts, returned, disapproved and cancelled requests aren't counted. Each uploaded template is one row; click Show lines to see its CC-GL lines. Click a Budget Code to open the request.</p>
          </section>
        </>
      )}
    </div>
  );
}

// The CC-GL lines behind one upload row.
function UploadLines({ lines }: { lines: SbuRequestLine[] }) {
  return (
    <div className="max-h-96 overflow-auto rounded border border-slate-200 bg-white">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-slate-50 text-left text-slate-600">
          <tr>
            <th className="px-2 py-1">Budget Code</th>
            <th className="px-2 py-1">Cost Center</th>
            <th className="px-2 py-1">Cost Center Name</th>
            <th className="px-2 py-1">GL Account</th>
            <th className="px-2 py-1">GL Account Name</th>
            <th className="px-2 py-1 text-right">Proposed</th>
            <th className="px-2 py-1 text-right">Net Amount</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className="border-t border-slate-100">
              <td className="px-2 py-1">
                <Link to={`/requests/${l.id}`} className="font-medium text-emerald-800 hover:underline">
                  {l.budgetCode ?? "View"}
                </Link>
              </td>
              <td className="px-2 py-1">{l.costCenter ?? "—"}</td>
              <td className="px-2 py-1">{l.costCenterName ?? "—"}</td>
              <td className="px-2 py-1">{l.glAccount ?? "—"}</td>
              <td className="px-2 py-1">{l.glAccountName ?? l.lineItem ?? "—"}</td>
              <td className="px-2 py-1 text-right tabular-nums">{peso(l.proposedAmount)}</td>
              <td className="px-2 py-1 text-right tabular-nums">{peso(net(l))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
