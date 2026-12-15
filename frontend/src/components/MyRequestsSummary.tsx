import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, type BudgetRequest } from "../api/client";
import { DataTable } from "./DataTable";
import { SectionLabel } from "./TabBar";
import { budgetRequestColumns } from "../pages/InboxPage";

type Group = "DRAFT" | "IN_REVIEW" | "RETURNED" | "APPROVED" | "CLOSED";

const GROUPS: { key: Group; label: string; tone: string; active: string }[] = [
  { key: "DRAFT", label: "Drafts", tone: "border-slate-200 bg-slate-50 text-slate-700", active: "ring-slate-400" },
  { key: "IN_REVIEW", label: "In Review", tone: "border-blue-200 bg-blue-50 text-blue-800", active: "ring-blue-400" },
  { key: "RETURNED", label: "Returned to Me", tone: "border-amber-200 bg-amber-50 text-amber-800", active: "ring-amber-400" },
  { key: "APPROVED", label: "Approved", tone: "border-emerald-200 bg-emerald-50 text-emerald-800", active: "ring-emerald-400" },
  { key: "CLOSED", label: "Cancelled / Rejected", tone: "border-red-200 bg-red-50 text-red-700", active: "ring-red-300" },
];

function groupOf(r: BudgetRequest): Group {
  if (r.currentStage === "APPROVED" || r.currentStage === "UPLOADED_TO_SAP") return "APPROVED";
  if (r.currentStage === "CANCELLED" || r.currentStage === "REJECTED") return "CLOSED";
  if (r.currentStage === "RETURNED_TO_REQUESTOR" || (r.currentStage === "DRAFT" && r.status === "RETURNED")) return "RETURNED";
  if (r.currentStage === "DRAFT") return "DRAFT";
  return "IN_REVIEW";
}

const net = (r: BudgetRequest) => r.proposedAmount - r.budgetCutAmount;
const money = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });

// Home for employees with no centralized department of their own (so no Cap
// & Pool card): a summary of their own requests by status - click a tile to
// show only those - and the full breakdown under it, filterable per column
// and exportable. The Requestor column is left out since it's always them.
export function MyRequestsSummary({ fiscalYear }: { fiscalYear: number }) {
  const { data: requests = [], isLoading } = useQuery({
    queryKey: ["my-requests"],
    queryFn: async () => (await api.get<BudgetRequest[]>("/budget-requests/my-requests")).data,
  });
  const [group, setGroup] = useState<Group | null>(null);

  const yearRequests = useMemo(() => requests.filter((r) => r.fiscalYear === fiscalYear), [requests, fiscalYear]);
  const totals = useMemo(() => {
    const t = Object.fromEntries(GROUPS.map((g) => [g.key, { count: 0, amount: 0 }])) as Record<Group, { count: number; amount: number }>;
    for (const r of yearRequests) {
      const g = t[groupOf(r)];
      g.count += 1;
      g.amount += net(r);
    }
    return t;
  }, [yearRequests]);
  const rows = useMemo(() => (group ? yearRequests.filter((r) => groupOf(r) === group) : yearRequests), [yearRequests, group]);
  const columns = useMemo(() => budgetRequestColumns.filter((c) => c.key !== "requestor"), []);

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-700">My {fiscalYear} Requests — Summary</h2>
        <Link to="/requests/mine" className="text-xs font-medium text-emerald-700 hover:underline">
          Go to My Requests →
        </Link>
      </div>
      {isLoading ? (
        <div className="text-sm text-slate-400">Loading…</div>
      ) : yearRequests.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white/60 p-6 text-center text-sm text-slate-500">
          You have no {fiscalYear} requests yet.{" "}
          <Link to="/requests/new" className="font-medium text-emerald-700 hover:underline">
            Create a request
          </Link>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <button
              type="button"
              onClick={() => setGroup(null)}
              className={`rounded-lg border border-slate-300 bg-white p-3 text-left text-slate-800 shadow-sm hover:shadow ${group === null ? "ring-2 ring-emerald-500" : ""}`}
            >
              <div className="text-xs font-medium">All Requests</div>
              <div className="text-xl font-semibold">{yearRequests.length}</div>
              <div className="text-xs opacity-80">{money(yearRequests.reduce((s, r) => s + net(r), 0))}</div>
            </button>
            {GROUPS.map((g) => (
              <button
                key={g.key}
                type="button"
                onClick={() => setGroup(group === g.key ? null : g.key)}
                title={`Show only ${g.label.toLowerCase()} in the breakdown below`}
                className={`rounded-lg border p-3 text-left shadow-sm hover:shadow ${g.tone} ${group === g.key ? `ring-2 ${g.active}` : ""}`}
              >
                <div className="text-xs font-medium">{g.label}</div>
                <div className="text-xl font-semibold">{totals[g.key].count}</div>
                <div className="text-xs opacity-80">{money(totals[g.key].amount)}</div>
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">Amounts are net of budget cuts. Click a tile to show only those requests below.</p>

          <div className="mt-4">
            <SectionLabel>
              Breakdown{group ? ` — ${GROUPS.find((g) => g.key === group)!.label}` : ""}
            </SectionLabel>
            <DataTable
              rows={rows}
              columns={columns}
              rowKey={(r) => r.id}
              totals={["proposed", "cut", "approved"]}
              exportName={`My ${fiscalYear} Requests${group ? ` - ${GROUPS.find((g) => g.key === group)!.label.replace("/", "or")}` : ""}`}
              exportTitle={`My ${fiscalYear} Requests`}
              emptyText="No requests in this group."
            />
          </div>
        </>
      )}
    </section>
  );
}
