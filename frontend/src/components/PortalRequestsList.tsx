import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, type Department, type ExpenseLineItem } from "../api/client";
import { STAGE_LABELS, StatusBadge } from "./StatusBadge";
import { DataTable, type DataColumn } from "./DataTable";
import { REQUEST_CATEGORY_LABELS } from "../pages/MyRequestsPage";

export interface PoolConsumingRequest {
  id: string;
  ticketNumber: string | null;
  budgetCode: string | null;
  requestCategory: string;
  proposedAmount: number;
  budgetCutAmount: number;
  currentStage: string;
  businessJustification: string;
  updatedAt: string;
  department: Department;
  expenseLineItem: ExpenseLineItem;
  createdBy: { name: string; email: string };
}

const net = (r: PoolConsumingRequest) => Math.max(0, r.proposedAmount - r.budgetCutAmount);

// Same columns and look as My Requests, plus who asked for it - this list is
// everyone's requests against the department's pool, not just the viewer's.
const COLUMNS: DataColumn<PoolConsumingRequest>[] = [
  { key: "type", label: "Type", value: (r) => REQUEST_CATEGORY_LABELS[r.requestCategory] ?? r.requestCategory, className: "text-xs font-medium text-slate-500" },
  { key: "category", label: "Expense Category", value: (r) => r.expenseLineItem?.category ?? null, className: "text-xs text-slate-600" },
  {
    key: "item",
    label: "Expense Line Item",
    value: (r) => r.expenseLineItem?.name ?? null,
    render: (r) => (
      <Link to={`/requests/${r.id}`} className="font-medium text-emerald-800 hover:underline">
        {r.expenseLineItem?.name ?? "—"}
      </Link>
    ),
  },
  { key: "requestingDept", label: "Originating Department", value: (r) => r.department.name, className: "text-xs text-slate-600" },
  { key: "requestor", label: "Requested By", value: (r) => r.createdBy.name, className: "text-xs text-slate-600" },
  { key: "ticket", label: "Ticket #", value: (r) => r.ticketNumber, className: "whitespace-nowrap text-slate-500" },
  { key: "budgetCode", label: "Budget Code", value: (r) => r.budgetCode ?? r.expenseLineItem?.budgetCode ?? null, className: "whitespace-nowrap text-slate-500" },
  { key: "proposed", label: "Proposed Amount", numeric: true, value: (r) => r.proposedAmount, className: "font-medium text-slate-700" },
  { key: "cut", label: "Budget Cut", numeric: true, value: (r) => (r.budgetCutAmount > 0 ? r.budgetCutAmount : null), className: "text-slate-500" },
  { key: "approved", label: "Approved Amount", numeric: true, value: net, className: "font-medium text-emerald-800" },
  { key: "stage", label: "Stage", value: (r) => STAGE_LABELS[r.currentStage] ?? r.currentStage, render: (r) => <StatusBadge stage={r.currentStage} /> },
  {
    key: "justification",
    label: "Justification",
    value: (r) => r.businessJustification || null,
    render: (r) => (
      <div className="max-w-xs truncate text-xs text-slate-500" title={r.businessJustification}>
        {r.businessJustification || "—"}
      </div>
    ),
  },
];

// The drill-down behind the "Portal Approved and Pending Requests" stat tile
// — the individual requests that make up that department's
// totalPortalRequests figure (see budgetCalcService.ts's
// POOL_CONSUMING_STAGES). Shared between the Home dashboard (inline, under
// each department's Cap & Pool card) and the standalone
// /dashboard/:departmentId/requests page.
export function PortalRequestsList({ departmentId, fiscalYear, departmentName }: { departmentId: string; fiscalYear: number; departmentName?: string }) {
  const { data: requests = [], isLoading } = useQuery({
    queryKey: ["dashboard", departmentId, fiscalYear, "requests"],
    queryFn: async () => (await api.get<PoolConsumingRequest[]>(`/dashboard/${departmentId}/requests?fiscalYear=${fiscalYear}`)).data,
    enabled: !!departmentId,
  });

  if (isLoading) return <div className="text-sm text-slate-400">Loading…</div>;

  if (requests.length === 0) {
    return <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-500">No requests are currently consuming this department's pool.</div>;
  }

  const name = departmentName ?? "Department";
  return (
    <DataTable
      rows={requests}
      columns={COLUMNS}
      rowKey={(r) => r.id}
      totals={["proposed", "cut", "approved"]}
      exportName={`${name} - ${fiscalYear} Portal Approved and Pending Requests`}
      exportTitle={`${name} — ${fiscalYear} Portal Approved and Pending Requests (pool-consuming, net of budget cuts)`}
    />
  );
}
