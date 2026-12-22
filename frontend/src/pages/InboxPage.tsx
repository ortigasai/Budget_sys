import { RequestBudgetSummary } from "../components/RequestBudgetSummary";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DataTable, type DataColumn } from "../components/DataTable";
import { REQUEST_CATEGORY_LABELS } from "./MyRequestsPage";
import { api, boardTieOutWarning, downloadFile, MANPOWER_REQUEST_TYPE_LABELS, NPC_SBU_OPTIONS, requestLineDisplay, SBU_OPTIONS, type AdditionalHeadcountRequest, type BudgetRequest, type DemoUser, type HeadcountReviewDecision, type InboxNotification, type InboxNotifications, type MobilePhoneBudgetRequest, type Office365AccountRequest, type ReviewDecision, type RevenueBatchSummary } from "../api/client";
import { STAGE_LABELS, StatusBadge } from "../components/StatusBadge";
import { SearchableSelect } from "../components/SearchableSelect";
import { PageHeader } from "../components/PageHeader";
import { roleLabel } from "../components/RoleSwitcher";
import { useFiscalYear } from "../lib/fiscalCycle";
import { NewExpenseRequestsInboxSection } from "./NewExpenseRequestsInboxSection";

const SBU_LABEL = Object.fromEntries(SBU_OPTIONS.map((o) => [o.value, o.label])) as Record<string, string>;
const NPC_SBU_LABEL = Object.fromEntries(NPC_SBU_OPTIONS.map((o) => [o.value, o.label])) as Record<string, string>;

// Shared by the Budget Requests table and Review History, so both filter and
// export the same way.
function requestType(r: BudgetRequest) {
  return REQUEST_CATEGORY_LABELS[r.requestCategory] ?? r.requestCategory;
}
function requestItem(r: BudgetRequest) {
  return r.requestCategory === "NPC" && r.projectTitle ? r.projectTitle : requestLineDisplay(r).name;
}
// GAE: the line item's owning (centralized) department. SBU uploads and NPC
// have none, so their SBU stands in.
function owningDepartment(r: BudgetRequest) {
  return requestLineDisplay(r).ownerDepartmentName ?? (r.sbu ? SBU_LABEL[r.sbu] ?? r.sbu : r.npcSbu ? NPC_SBU_LABEL[r.npcSbu] ?? r.npcSbu : null);
}

export const budgetRequestColumns: DataColumn<BudgetRequest>[] = [
  { key: "type", label: "Type", value: requestType, className: "text-xs font-medium text-slate-500" },
  { key: "category", label: "Expense Category", value: (r) => r.expenseLineItem?.category ?? null, className: "text-xs text-slate-600" },
  {
    key: "item",
    label: "Expense Line Item",
    value: requestItem,
    render: (r) => (
      <>
        <Link to={`/requests/${r.id}`} className="font-medium text-emerald-800 hover:underline">
          {requestItem(r)}
        </Link>
        {r.bulkUploadBatch && (
          <button onClick={() => downloadFile(`/budget-requests/bulk-upload/${r.bulkUploadBatch!.id}/source-file`, r.bulkUploadBatch!.sourceFileRef)} className="block text-xs text-emerald-700 hover:underline">
            Download source file
          </button>
        )}
      </>
    ),
  },
  { key: "requestingDept", label: "Requesting Department", value: (r) => r.department.name, className: "text-xs text-slate-600" },
  { key: "owningDept", label: "Owning Department", value: owningDepartment, className: "text-xs text-slate-600" },
  { key: "requestor", label: "Requestor", value: (r) => r.createdBy?.name ?? null, className: "text-xs text-slate-600" },
  { key: "ticket", label: "Ticket #", value: (r) => r.ticketNumber ?? null, className: "whitespace-nowrap text-slate-500" },
  { key: "budgetCode", label: "Budget Code", value: (r) => requestLineDisplay(r).budgetCode ?? null, className: "whitespace-nowrap text-slate-500" },
  { key: "proposed", label: "Proposed Amount", numeric: true, value: (r) => r.proposedAmount, className: "font-medium text-slate-700" },
  { key: "cut", label: "Budget Cut", numeric: true, value: (r) => (r.budgetCutAmount > 0 ? r.budgetCutAmount : null), className: "text-slate-500" },
  { key: "approved", label: "Approved Amount", numeric: true, value: (r) => r.proposedAmount - r.budgetCutAmount, className: "font-medium text-emerald-800" },
  { key: "stage", label: "Stage", value: (r) => STAGE_LABELS[r.currentStage] ?? r.currentStage, render: (r) => <StatusBadge stage={r.currentStage} /> },
];

const HEADCOUNT_DECISION_ENDPOINT: Record<string, string> = {
  DEPT_HEAD_REVIEW: "dept-head",
  HR_ANALYST_REVIEW: "hr-analyst",
  HR_HEAD_REVIEW: "hr-head",
};

// Per user direction: Inbox isn't only approval queues - it's also where a
// returned-to-you request becomes visible as something needing YOUR action,
// not just a status badge buried in My Requests. Reuses the same
// /budget-requests/my-requests list MyRequestsPage.tsx already fetches,
// filtered to this user's own requests currently sitting back with them -
// status "RETURNED" is set by workflowService.ts's returnRequest only when
// the stage goes all the way back to DRAFT (i.e. to the requestor, not just
// to an earlier reviewer - that case stays in that reviewer's own queue
// instead). Shown first, ahead of the review queues below, since it's the
// viewer's own pending action rather than something delegated to them.
function MyReturnedRequestsSection() {
  const { data: requests = [] } = useQuery({
    queryKey: ["my-requests"],
    queryFn: async () => (await api.get<BudgetRequest[]>("/budget-requests/my-requests")).data,
  });
  const returned = requests.filter((r) => r.status === "RETURNED");
  if (returned.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-red-600 px-2 py-0.5 text-xs font-bold text-white">{returned.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-red-700">Returned to You</h2>
      </div>
      {returned.map((r) => {
        const lastDecision = r.reviewDecisions[r.reviewDecisions.length - 1];
        return (
          <Link key={r.id} to={`/requests/${r.id}`} className="block rounded-lg border border-slate-200 border-l-4 border-l-red-400 bg-white p-4 text-sm shadow-sm hover:bg-red-50/40">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium tracking-wide text-slate-400">{requestLineDisplay(r).category}</div>
                <div className="font-medium text-emerald-800">{requestLineDisplay(r).name}</div>
                <div className="text-xs text-slate-500">
                  {r.department.name}
                  {requestLineDisplay(r).ownerDepartmentName ? ` → ${requestLineDisplay(r).ownerDepartmentName}` : ""} · {r.proposedAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                </div>
              </div>
              <StatusBadge stage={r.currentStage} />
            </div>
            {lastDecision?.comment && <div className="mt-1 text-xs italic text-slate-500">"{lastDecision.comment}"</div>}
          </Link>
        );
      })}
    </div>
  );
}

// "Your request was approved" - one entry per approval of the user's own
// requests, newest first. Opening the Inbox marks them seen (the sidebar's
// bell count clears), but entries that were new keep their "New" tag until
// the user leaves the page. "×" closes one, "Close all" closes every one
// listed; they stay closed, and the box disappears when none are left.
function NotificationsSection() {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["notifications"],
    queryFn: async () => (await api.get<InboxNotifications>("/notifications")).data,
    refetchInterval: 60_000,
  });
  const [seenBefore, setSeenBefore] = useState<string | null | undefined>(undefined);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (!data || seenBefore !== undefined) return;
    setSeenBefore(data.seenAt);
    if (data.unreadCount > 0) {
      api
        .post<{ seenAt: string }>("/notifications/seen")
        .then((res) => queryClient.setQueryData<InboxNotifications>(["notifications"], (old) => (old ? { ...old, seenAt: res.data.seenAt, unreadCount: 0 } : old)))
        .catch(() => undefined);
    }
  }, [data, seenBefore, queryClient]);
  const [closeError, setCloseError] = useState(false);
  // Hidden right away; put back if the server couldn't save it.
  const close = useMutation({
    mutationFn: async (target: { id: string; at: string } | { upTo: string }) => (await api.post("/notifications/close", target)).data,
    onMutate: async (target) => {
      setCloseError(false);
      await queryClient.cancelQueries({ queryKey: ["notifications"] });
      queryClient.setQueryData<InboxNotifications>(["notifications"], (old) =>
        old ? { ...old, notifications: old.notifications.filter((n) => ("upTo" in target ? n.at > target.upTo : n.id !== target.id)) } : old
      );
    },
    onError: () => setCloseError(true),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
  });

  if (!data || data.notifications.length === 0) return null;
  const items = data.notifications;
  const isNew = (n: InboxNotification) => seenBefore === null || (!!seenBefore && n.at > seenBefore);
  const newCount = items.filter(isNew).length;
  const shown = showAll ? items : items.slice(0, 5);

  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-4 shadow-sm">
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden>🔔</span>
        <h2 className="text-sm font-semibold tracking-wide text-sky-900">Notifications</h2>
        {newCount > 0 && <span className="rounded-full bg-sky-500 px-2 py-0.5 text-[11px] font-bold text-white">{newCount} new</span>}
        {closeError && <span className="text-xs text-red-700">Could not close. Please try again.</span>}
        <button type="button" onClick={() => close.mutate({ upTo: items[0].at })} className="ml-auto text-xs font-medium text-sky-800 hover:underline">
          Close all
        </button>
      </div>
      <ul className="space-y-1.5">
          {shown.map((n) => (
            <li key={n.id} className="flex items-start gap-1">
              <Link
                to={n.link}
                className={`flex min-w-0 flex-1 items-start gap-3 rounded-md border px-3 py-2 text-sm hover:bg-white ${isNew(n) ? "border-sky-300 bg-white" : "border-transparent bg-white/60"}`}
              >
                <span aria-hidden className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white ${n.final ? "bg-emerald-600" : "bg-sky-500"}`}>
                  ✓
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-slate-700">
                    {n.final ? (
                      <>
                        Your request <span className="font-semibold text-emerald-800">{notificationTitle(n)}</span> is <span className="font-semibold text-emerald-700">fully approved</span> — final approval by {n.approvedBy}.
                      </>
                    ) : (
                      <>
                        Your request <span className="font-semibold text-emerald-800">{notificationTitle(n)}</span> was approved by <span className="font-medium">{n.approvedBy}</span> ({StageLabel(n.stage)}).
                      </>
                    )}
                  </div>
                  <div className="text-xs text-slate-500">
                    {[
                      n.ticket ? `Ticket #${n.ticket}` : null,
                      n.amount !== null ? peso(n.amount) : null,
                      n.final ? null : `Now at: ${STAGE_LABELS[n.nowStage] ?? StageLabel(n.nowStage)}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {n.comment && <div className="text-xs italic text-slate-500">"{n.comment}"</div>}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {isNew(n) && <span className="rounded bg-sky-500 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">New</span>}
                  <span className="whitespace-nowrap text-xs text-slate-400">{new Date(n.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
                </div>
              </Link>
              <button
                type="button"
                onClick={() => close.mutate({ id: n.id, at: n.at })}
                className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-lg leading-none text-slate-400 hover:bg-sky-100 hover:text-slate-700"
                aria-label={`Close notification: ${notificationTitle(n)}`}
                title="Close"
              >
                ×
              </button>
            </li>
          ))}
      </ul>
      {items.length > 5 && (
        <button type="button" onClick={() => setShowAll((s) => !s)} className="mt-2 text-xs font-medium text-sky-800 hover:underline">
          {showAll ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}

function notificationTitle(n: InboxNotification) {
  if (n.kind === "sbu-batch") {
    const type = REQUEST_CATEGORY_LABELS[n.requestCategory ?? ""] ?? n.requestCategory;
    return `${type} upload — ${SBU_LABEL[n.title] ?? n.title}${n.lineCount && n.lineCount > 1 ? ` (${n.lineCount} lines)` : ""}`;
  }
  if (n.kind === "headcount") return `Manpower Request — ${n.title}`;
  const type = REQUEST_CATEGORY_LABELS[n.requestCategory ?? ""] ?? n.requestCategory;
  return `${type}: ${n.title}`;
}

function HeadcountInboxSection() {
  const queryClient = useQueryClient();
  const { data: requests = [] } = useQuery({
    queryKey: ["additional-headcount-inbox"],
    queryFn: async () => (await api.get<AdditionalHeadcountRequest[]>("/additional-headcount/inbox")).data,
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const decide = useMutation({
    mutationFn: async ({ request, decision }: { request: AdditionalHeadcountRequest; decision: "APPROVE" | "RETURN" }) => {
      const endpoint = HEADCOUNT_DECISION_ENDPOINT[request.currentStage];
      return (await api.post(`/additional-headcount/${request.id}/decisions/${endpoint}`, { decision, comment: comment || undefined })).data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["additional-headcount-inbox"] });
      // An HR Head APPROVE here may have just created a new Office 365
      // Account request for IS & IT and a Mobile Phone budget request for
      // Admin Services — refresh both queues too.
      queryClient.invalidateQueries({ queryKey: ["office365-inbox"] });
      queryClient.invalidateQueries({ queryKey: ["mobile-phone-budget-inbox"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      setExpanded(null);
      setComment("");
      setError(null);
    },
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });

  if (requests.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{requests.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Manpower Requests</h2>
      </div>
      {requests.map((r) => {
        const isOpen = expanded === r.id;
        return (
          <div key={r.id} className="rounded-lg border border-slate-200 border-l-4 border-l-emerald-400 bg-white p-4 text-sm shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-medium">
                  {r.position} (Rank {r.rank}) — {r.company.code}
                </span>
                <div className="text-xs font-medium text-slate-600">
                  {MANPOWER_REQUEST_TYPE_LABELS[r.requestType]}
                  {r.requestType === "REPLACEMENT" && r.resignedEmployeeName ? ` · replaces ${r.resignedEmployeeName}` : ""}
                </div>
                <div className="text-xs text-slate-500">
                  {r.department.name} · by {r.createdBy.name} · est. hire{" "}
                  {new Date(r.estimatedHireDate).toLocaleDateString()}
                </div>
              </div>
              <button
                onClick={() => {
                  setExpanded(isOpen ? null : r.id);
                  setComment("");
                  setError(null);
                }}
                className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
              >
                {isOpen ? "Close" : "Review"}
              </button>
            </div>
            {isOpen && (
              <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                <div className="text-slate-600">{r.justification}</div>
                <DecisionHistoryList decisions={r.reviewDecisions} />
                <label className="block text-xs font-medium text-slate-600">Comment (required to Return)</label>
                <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                {error && <div className="text-red-700">{error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => decide.mutate({ request: r, decision: "APPROVE" })} disabled={decide.isPending} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                    Approve
                  </button>
                  <button onClick={() => decide.mutate({ request: r, decision: "RETURN" })} disabled={decide.isPending} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                    Return
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Notes_8: "Request of Additional Headcount will automatically trigger
// request for additional Office 365 Account. This will route to IS & IT for
// review and approval." A single Approve/Reject decision, unlike the
// headcount request's own multi-stage chain — this runs in parallel and
// doesn't gate it.
function Office365InboxSection() {
  const queryClient = useQueryClient();
  const { data: requests = [] } = useQuery({
    queryKey: ["office365-inbox"],
    queryFn: async () => (await api.get<Office365AccountRequest[]>("/additional-headcount/office365-inbox")).data,
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const decide = useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: "APPROVE" | "REJECT" }) => (await api.post(`/additional-headcount/office365/${id}/decision`, { decision, comment: comment || undefined })).data,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["office365-inbox"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      setExpanded(null);
      setComment("");
      setError(null);
    },
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });

  if (requests.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{requests.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Office 365 Account Requests</h2>
      </div>
      {requests.map((r) => {
        const isOpen = expanded === r.id;
        const hr = r.additionalHeadcountRequest;
        return (
          <div key={r.id} className="rounded-lg border border-slate-200 border-l-4 border-l-purple-400 bg-white p-4 text-sm shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-medium">
                  {hr.code} — {hr.position} (Rank {hr.rank}) — {hr.company.code}
                </span>
                <div className="text-xs text-slate-500">
                  {hr.department.name} · headcount approved for {hr.createdBy.name}
                </div>
              </div>
              <button
                onClick={() => {
                  setExpanded(isOpen ? null : r.id);
                  setComment("");
                  setError(null);
                }}
                className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
              >
                {isOpen ? "Close" : "Review"}
              </button>
            </div>
            {isOpen && (
              <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                <label className="block text-xs font-medium text-slate-600">Comment (required to Reject)</label>
                <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                {error && <div className="text-red-700">{error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => decide.mutate({ id: r.id, decision: "APPROVE" })} disabled={decide.isPending} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                    Approve
                  </button>
                  <button onClick={() => decide.mutate({ id: r.id, decision: "REJECT" })} disabled={decide.isPending} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                    Reject
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Notes_8 (revised): "Request of Additional Headcount will also
// automatically trigger request for Mobile Phone budget once the Additional
// Headcount is approved. This will route to Admin Services for review and
// approval." Same single-stage shape as Office365InboxSection above, just a
// different reviewing department.
function MobilePhoneBudgetInboxSection() {
  const queryClient = useQueryClient();
  const { data: requests = [] } = useQuery({
    queryKey: ["mobile-phone-budget-inbox"],
    queryFn: async () => (await api.get<MobilePhoneBudgetRequest[]>("/additional-headcount/mobile-phone-budget-inbox")).data,
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const decide = useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: "APPROVE" | "REJECT" }) =>
      (
        await api.post(`/additional-headcount/mobile-phone-budget/${id}/decision`, {
          decision,
          comment: comment || undefined,
        })
      ).data,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["mobile-phone-budget-inbox"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      setExpanded(null);
      setComment("");
      setError(null);
    },
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });

  if (requests.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{requests.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Mobile Phone Budget Requests</h2>
      </div>
      {requests.map((r) => {
        const isOpen = expanded === r.id;
        const hr = r.additionalHeadcountRequest;
        return (
          <div key={r.id} className="rounded-lg border border-slate-200 border-l-4 border-l-purple-400 bg-white p-4 text-sm shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-medium">
                  {hr.code} — {hr.position} (Rank {hr.rank}) — {hr.company.code}
                </span>
                <div className="text-xs text-slate-500">
                  {hr.department.name} · headcount approved for {hr.createdBy.name}
                </div>
              </div>
              <button
                onClick={() => {
                  setExpanded(isOpen ? null : r.id);
                  setComment("");
                  setError(null);
                }}
                className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
              >
                {isOpen ? "Close" : "Review"}
              </button>
            </div>
            {isOpen && (
              <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                <label className="block text-xs font-medium text-slate-600">Comment (required to Reject)</label>
                <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                {error && <div className="text-red-700">{error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => decide.mutate({ id: r.id, decision: "APPROVE" })} disabled={decide.isPending} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                    Approve
                  </button>
                  <button onClick={() => decide.mutate({ id: r.id, decision: "REJECT" })} disabled={decide.isPending} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                    Reject
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface ForecastSubmissionListItem {
  id: string;
  departmentId: string;
  stage: string;
  department: { name: string };
  reviewDecisions: ReviewDecision[];
}

const FORECAST_DECISION_ENDPOINT: Record<string, string> = {
  HEAD_REVIEW: "head-decision",
  BUDGET_OFFICER_REVIEW: "budget-officer-decision",
};

function ForecastInboxSection() {
  const queryClient = useQueryClient();
  const { forecastYear } = useFiscalYear();
  const { data: submissions = [] } = useQuery({
    queryKey: ["forecast-inbox"],
    queryFn: async () => (await api.get<ForecastSubmissionListItem[]>("/forecast/inbox/pending")).data,
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const decide = useMutation({
    mutationFn: async ({ submission, decision }: { submission: ForecastSubmissionListItem; decision: "APPROVE" | "RETURN" }) => {
      const endpoint = FORECAST_DECISION_ENDPOINT[submission.stage];
      return (await api.post(`/forecast/${submission.departmentId}/${endpoint}`, { decision, comment: comment || undefined })).data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["forecast-inbox"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      setExpanded(null);
      setComment("");
      setError(null);
    },
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });

  if (submissions.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{submissions.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Forecast Approvals</h2>
      </div>
      {submissions.map((s) => {
        const isOpen = expanded === s.id;
        return (
          <div key={s.id} className="rounded-lg border border-slate-200 border-l-4 border-l-blue-400 bg-white p-4 text-sm shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <Link to="/forecast" className="font-medium text-emerald-800 hover:underline">
                  {s.department.name} — {forecastYear} Remaining Months Forecast
                </Link>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge stage={s.stage} />
                <button
                  onClick={() => {
                    setExpanded(isOpen ? null : s.id);
                    setComment("");
                    setError(null);
                  }}
                  className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
                >
                  {isOpen ? "Close" : "Review"}
                </button>
              </div>
            </div>
            {isOpen && (
              <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                <DecisionHistoryList decisions={s.reviewDecisions} />
                <label className="block text-xs font-medium text-slate-600">Comment (required to Return)</label>
                <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                {error && <div className="text-red-700">{error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => decide.mutate({ submission: s, decision: "APPROVE" })} disabled={decide.isPending} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                    Approve
                  </button>
                  <button onClick={() => decide.mutate({ submission: s, decision: "RETURN" })} disabled={decide.isPending} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                    Return
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function peso(n: number) {
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

const REVENUE_DECISION_ENDPOINT: Record<string, string> = {
  REVENUE_BU_FINANCE_OFFICER_REVIEW: "bu-finance-officer",
  REVENUE_BU_FINANCE_HEAD_REVIEW: "bu-finance-head",
  REVENUE_BUDGET_OFFICER_REVIEW: "budget-officer",
  REVENUE_BCA_HEAD_REVIEW: "bca-head",
};

// Merged in per user request - Revenue batches used to have their own
// standalone "Revenue Approvals" page (RevenueInboxPage.tsx); a Revenue
// batch always travels through its 4-stage SBU-role chain as one unit (see
// workflowService.ts's revenueBatchDecision), so reviewing it is one action
// per batch, not per CC-GL row - a separate shape from the generic
// BudgetRequest section below, which never sees Revenue's rows (they never
// hold one of its stage values).
function RevenueBatchInboxSection() {
  const queryClient = useQueryClient();
  const { data: batches = [] } = useQuery({
    queryKey: ["revenue-batches", "inbox"],
    queryFn: async () => (await api.get<RevenueBatchSummary[]>("/revenue-batches/inbox")).data,
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const decide = useMutation({
    mutationFn: async ({ batch, decision }: { batch: RevenueBatchSummary; decision: "APPROVE" | "RETURN" }) => {
      const endpoint = REVENUE_DECISION_ENDPOINT[batch.currentStage];
      return (await api.post(`/revenue-batches/${batch.id}/decisions/${endpoint}`, { decision, comment: comment || undefined })).data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["revenue-batches"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      setExpanded(null);
      setComment("");
      setError(null);
    },
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });

  if (batches.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{batches.length}</span>
        <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Revenue Approvals</h2>
      </div>
      {batches.map((b) => {
        const isOpen = expanded === b.id;
        return (
          <div key={b.id} className="rounded-lg border border-slate-200 border-l-4 border-l-teal-400 bg-white p-4 text-sm shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <span className="font-medium">
                  {b.sbu} · {b.company?.name}
                </span>
                <div className="text-xs text-slate-500">
                  {b.rowCount} CC-GL row(s) · {peso(b.totalAmount)}
                </div>
                {boardTieOutWarning(b) && (
                  <div className="mt-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-800">
                    <span className="font-semibold">Warning:</span> {boardTieOutWarning(b)}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge stage={b.currentStage} />
                <button
                  onClick={() => {
                    setExpanded(isOpen ? null : b.id);
                    setComment("");
                    setError(null);
                  }}
                  className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100"
                >
                  {isOpen ? "Close" : "Review"}
                </button>
              </div>
            </div>
            {isOpen && (
              <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                <label className="block text-xs font-medium text-slate-600">Comment (required to Return)</label>
                <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                {error && <div className="text-red-700">{error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => decide.mutate({ batch: b, decision: "APPROVE" })} disabled={decide.isPending} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                    {b.currentStage === "REVENUE_BUDGET_OFFICER_REVIEW" ? "Approve & Finalize" : "Approve"}
                  </button>
                  <button onClick={() => decide.mutate({ batch: b, decision: "RETURN" })} disabled={decide.isPending || !comment.trim()} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                    Return
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const DECISION_LABELS: Record<string, string> = { APPROVE: "Approved", REJECT: "Rejected", RETURN: "Returned", REASSIGN: "Reassigned", CANCEL: "Cancelled" };
const DECISION_COLORS: Record<string, string> = {
  APPROVE: "bg-emerald-100 text-emerald-800",
  REJECT: "bg-red-100 text-red-700",
  RETURN: "bg-red-100 text-red-700",
  REASSIGN: "bg-blue-100 text-blue-700",
  CANCEL: "bg-slate-200 text-slate-600",
};

function DecisionBadge({ decision }: { decision: string }) {
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${DECISION_COLORS[decision] ?? "bg-slate-100"}`}>{DECISION_LABELS[decision] ?? decision}</span>;
}

interface DecisionLike {
  id: string;
  stage: string;
  decision: string;
  comment: string | null;
  timestamp: string;
  decidedBy: { name: string };
}

// Notes_9: "include also the history of approval" — a pending item's own
// past decisions (e.g. Dept Head already approved, now waiting on you)
// weren't visible anywhere in the Inbox itself; ReviewHistorySection below
// only covers what *this* user has personally decided on. Every
// inbox query already fetches `reviewDecisions` (DETAIL_INCLUDE), so this
// just renders what was already there.
function DecisionHistoryList({ decisions }: { decisions: DecisionLike[] }) {
  if (decisions.length === 0) return null;
  return (
    <div className="space-y-1.5 border-t border-slate-100 pt-2">
      <div className="text-xs font-medium tracking-wide text-slate-400">Approval History</div>
      {decisions.map((d) => (
        <div key={d.id} className="flex items-center justify-between gap-3 text-xs">
          <div className="min-w-0 text-slate-600">
            <span className="font-medium text-slate-700">{d.decidedBy.name}</span> — {StageLabel(d.stage)}
            {d.comment && <span className="italic text-slate-500"> —"{d.comment}"</span>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <DecisionBadge decision={d.decision} />
            <span className="text-slate-400">{new Date(d.timestamp).toLocaleDateString()}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

const STAGE_DISPLAY: Record<string, string> = {
  DEPT_HEAD_REVIEW: "Department Head",
  CFO_APPROVAL: "CFO",
  CENTRALIZED_L1_REVIEW: "Centralized Department Requestor/Reviewer",
  CENTRALIZED_HEAD_REVIEW: "Centralized Department Head",
  CENTRALIZED_HEAD_2_REVIEW: "2nd Centralized Department Head",
  BCA_HEAD_REVIEW: "BC&A Head",
  BUDGET_OFFICER_REVIEW: "Budget Officer",
  BUDGET_OFFICER_VALIDATION: "Budget Officer Validation",
  SF_VALIDATION: "SBU Finance Validation",
  SF_HEAD_REVIEW: "SBU Finance Head",
  BUDGET_OFFICER_ROUTING: "Budget Officer Routing",
  SBU_HEAD_REVIEW: "SBU or Division Head",
  HR_ANALYST_REVIEW: "HR Analyst",
  HR_HEAD_REVIEW: "HR Head",
  HEAD_REVIEW: "Centralized Department Head",
  REVIEWER_REVIEW: "Centralized Department Reviewer",
  APPROVER_REVIEW: "Centralized Department Approver",
  REVENUE_BU_FINANCE_OFFICER_REVIEW: "BU Finance Officer",
  REVENUE_BU_FINANCE_HEAD_REVIEW: "BU Finance Head",
  REVENUE_BUDGET_OFFICER_REVIEW: "Budget Officer",
  REVENUE_BCA_HEAD_REVIEW: "BC&A Head",
};

function StageLabel(stage: string): string {
  return STAGE_DISPLAY[stage] ?? stage;
}

interface ForecastReviewedItem {
  id: string;
  department: { name: string };
  myDecision: ReviewDecision;
}

// Once a decision moves an item past the current user's stage, it vanishes
// from the queues above with no trace — this collects everything the user
// has personally decided on (across all three inbox categories) so that
// history isn't lost, only out of the way. Collapsed by default since it's
// a reference trail, not something waiting on action.
function ReviewHistorySection() {
  const { forecastYear } = useFiscalYear();
  const { data: budgetHistory = [] } = useQuery({
    queryKey: ["reviewed-by-me", "budget-requests"],
    queryFn: async () => (await api.get<(BudgetRequest & { myDecision: ReviewDecision })[]>("/budget-requests/reviewed-by-me")).data,
  });
  const { data: headcountHistory = [] } = useQuery({
    queryKey: ["reviewed-by-me", "headcount"],
    queryFn: async () => (await api.get<(AdditionalHeadcountRequest & { myDecision: HeadcountReviewDecision })[]>("/additional-headcount/reviewed-by-me")).data,
  });
  const { data: forecastHistory = [] } = useQuery({
    queryKey: ["reviewed-by-me", "forecast"],
    queryFn: async () => (await api.get<ForecastReviewedItem[]>("/forecast/reviewed-by-me")).data,
  });
  const { data: office365History = [] } = useQuery({
    queryKey: ["reviewed-by-me", "office365"],
    queryFn: async () => (await api.get<Office365AccountRequest[]>("/additional-headcount/office365/reviewed-by-me")).data,
  });
  const { data: mobilePhoneBudgetHistory = [] } = useQuery({
    queryKey: ["reviewed-by-me", "mobile-phone-budget"],
    queryFn: async () => (await api.get<MobilePhoneBudgetRequest[]>("/additional-headcount/mobile-phone-budget/reviewed-by-me")).data,
  });
  const { data: revenueBatchHistory = [] } = useQuery({
    queryKey: ["reviewed-by-me", "revenue-batches"],
    queryFn: async () => (await api.get<(RevenueBatchSummary & { myDecision: ReviewDecision })[]>("/revenue-batches/reviewed-by-me")).data,
  });

  const [open, setOpen] = useState(false);

  const blank = { category: null, owningDept: null, requestor: null, ticket: null, budgetCode: null, proposed: null, cut: null, approved: null, currentStage: null } as const;
  const entries: HistoryEntry[] = [
    // Revenue's CC-GL rows are left out here - each Revenue batch is one
    // entry below, the way it's reviewed.
    ...budgetHistory
      .filter((r) => r.requestCategory !== "REVENUE")
      .map((r) => ({
        id: `budget-${r.id}`,
        type: requestType(r),
        category: r.expenseLineItem?.category ?? null,
        item: requestItem(r),
        requestingDept: r.department.name,
        owningDept: owningDepartment(r),
        requestor: r.createdBy?.name ?? null,
        ticket: r.ticketNumber ?? null,
        budgetCode: requestLineDisplay(r).budgetCode ?? null,
        proposed: r.proposedAmount,
        cut: r.budgetCutAmount > 0 ? r.budgetCutAmount : null,
        approved: r.proposedAmount - r.budgetCutAmount,
        currentStage: STAGE_LABELS[r.currentStage] ?? r.currentStage,
        link: `/requests/${r.id}`,
        decision: r.myDecision,
      })),
    ...headcountHistory.map((r) => ({
      ...blank,
      id: `headcount-${r.id}`,
      type: MANPOWER_REQUEST_TYPE_LABELS[r.requestType] ?? "Manpower Request",
      item: `${r.position} (Rank ${r.rank}) — ${r.company.code}`,
      requestingDept: r.department.name,
      requestor: r.createdBy?.name ?? null,
      currentStage: STAGE_LABELS[r.currentStage] ?? StageLabel(r.currentStage),
      link: `/requests/headcount/${r.id}`,
      decision: r.myDecision,
    })),
    ...forecastHistory.map((s) => ({
      ...blank,
      id: `forecast-${s.id}`,
      type: "Forecast",
      item: `${forecastYear} Remaining Months Forecast`,
      requestingDept: s.department.name,
      link: "/forecast",
      decision: s.myDecision,
    })),
    // Notes_14: Office 365/Mobile Phone follow-ons are now a two-stage
    // chain (Reviewer, then Approver) — the backend already resolves which
    // of the two stages *this* viewer decided into `myDecision`, so it's
    // used directly rather than re-derived here.
    ...office365History.map((r) => ({
      ...blank,
      id: `office365-${r.id}`,
      type: "Office 365 Account",
      item: `${r.additionalHeadcountRequest.code} — ${r.additionalHeadcountRequest.position} (${r.additionalHeadcountRequest.company.code})`,
      requestingDept: r.additionalHeadcountRequest.department.name,
      requestor: r.additionalHeadcountRequest.createdBy?.name ?? null,
      link: undefined,
      decision: r.myDecision!,
    })),
    ...mobilePhoneBudgetHistory.map((r) => ({
      ...blank,
      id: `mobile-phone-budget-${r.id}`,
      type: "Mobile Phone Budget",
      item: `${r.additionalHeadcountRequest.code} — ${r.additionalHeadcountRequest.position} (${r.additionalHeadcountRequest.company.code})`,
      requestingDept: r.additionalHeadcountRequest.department.name,
      requestor: r.additionalHeadcountRequest.createdBy?.name ?? null,
      link: undefined,
      decision: r.myDecision!,
    })),
    ...revenueBatchHistory.map((b) => ({
      ...blank,
      id: `revenue-batch-${b.id}`,
      type: "Revenue",
      item: `${b.rowCount} CC-GL row(s) · ${b.company?.name ?? "—"}`,
      requestingDept: null,
      owningDept: b.sbu ? SBU_LABEL[b.sbu] ?? b.sbu : null,
      proposed: b.totalAmount,
      approved: b.totalAmount,
      currentStage: STAGE_LABELS[b.currentStage] ?? StageLabel(b.currentStage),
      link: `/requests/new?tab=revenue&batch=${b.id}`,
      decision: b.myDecision,
    })),
  ]
    .filter((e) => !!e.decision)
    .sort((a, b) => new Date(b.decision.timestamp).getTime() - new Date(a.decision.timestamp).getTime());

  if (entries.length === 0) return null;

  return (
    <div className="space-y-3">
      <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-2 text-sm font-semibold tracking-wide text-slate-500 hover:text-emerald-800">
        <span className="rounded bg-slate-200 px-2 py-0.5 text-xs font-bold text-slate-600">{entries.length}</span>
        Review History
        <span className="text-xs font-normal normal-case text-slate-400">{open ? "(hide)" : "(show)"}</span>
      </button>
      {open && <DataTable rows={entries} columns={HISTORY_COLUMNS} rowKey={(e) => e.id} exportName={`Inbox - Review History - ${new Date().toISOString().slice(0, 10)}`} exportTitle="Inbox - Review History (your own decisions)" />}
    </div>
  );
}

interface HistoryEntry {
  id: string;
  type: string;
  category: string | null;
  item: string;
  requestingDept: string | null;
  owningDept: string | null;
  requestor: string | null;
  ticket: string | null;
  budgetCode: string | null;
  proposed: number | null;
  cut: number | null;
  approved: number | null;
  currentStage: string | null;
  link: string | undefined;
  decision: { stage: string; decision: string; comment: string | null; timestamp: string };
}

const HISTORY_COLUMNS: DataColumn<HistoryEntry>[] = [
  { key: "decidedOn", label: "Decided On", value: (e) => e.decision.timestamp.slice(0, 10), render: (e) => new Date(e.decision.timestamp).toLocaleDateString(), className: "whitespace-nowrap text-xs text-slate-500" },
  { key: "type", label: "Type", value: (e) => e.type, className: "text-xs font-medium text-slate-500" },
  { key: "category", label: "Expense Category", value: (e) => e.category, className: "text-xs text-slate-600" },
  {
    key: "item",
    label: "Expense Line Item",
    value: (e) => e.item,
    render: (e) =>
      e.link ? (
        <Link to={e.link} className="font-medium text-emerald-800 hover:underline">
          {e.item}
        </Link>
      ) : (
        <span className="font-medium text-slate-700">{e.item}</span>
      ),
  },
  { key: "requestingDept", label: "Requesting Department", value: (e) => e.requestingDept, className: "text-xs text-slate-600" },
  { key: "owningDept", label: "Owning Department", value: (e) => e.owningDept, className: "text-xs text-slate-600" },
  { key: "requestor", label: "Requestor", value: (e) => e.requestor, className: "text-xs text-slate-600" },
  { key: "ticket", label: "Ticket #", value: (e) => e.ticket, className: "whitespace-nowrap text-slate-500" },
  { key: "budgetCode", label: "Budget Code", value: (e) => e.budgetCode, className: "whitespace-nowrap text-slate-500" },
  { key: "proposed", label: "Proposed Amount", numeric: true, value: (e) => e.proposed, className: "font-medium text-slate-700" },
  { key: "cut", label: "Budget Cut", numeric: true, value: (e) => e.cut, className: "text-slate-500" },
  { key: "approved", label: "Approved Amount", numeric: true, value: (e) => e.approved, className: "font-medium text-emerald-800" },
  { key: "myStage", label: "My Stage", value: (e) => StageLabel(e.decision.stage), className: "text-xs text-slate-600" },
  { key: "decision", label: "My Decision", value: (e) => DECISION_LABELS[e.decision.decision] ?? e.decision.decision, render: (e) => <DecisionBadge decision={e.decision.decision} /> },
  { key: "comment", label: "My Comment", value: (e) => e.decision.comment ?? null, className: "max-w-xs text-xs italic text-slate-500" },
  { key: "currentStage", label: "Current Stage", value: (e) => e.currentStage, className: "text-xs text-slate-600" },
];

// The Inbox's actions on the selected requests (POST /budget-requests/bulk-decision).
type BulkAction = "APPROVE" | "RETURN_PREVIOUS" | "RETURN_REQUESTOR" | "CANCEL" | "REASSIGN";
const BULK_ACTIONS: Record<BulkAction, { label: string; done: string; className: string }> = {
  APPROVE: { label: "Approve Selected", done: "approved", className: "bg-emerald-700 text-white hover:bg-emerald-600" },
  RETURN_PREVIOUS: { label: "Return to Previous Stage", done: "returned", className: "bg-amber-600 text-white hover:bg-amber-500" },
  RETURN_REQUESTOR: { label: "Return to Requestor", done: "returned", className: "bg-red-600 text-white hover:bg-red-500" },
  CANCEL: { label: "Cancel Tickets", done: "cancelled", className: "border border-red-300 bg-white text-red-700 hover:bg-red-50" },
  REASSIGN: { label: "Reassign", done: "reassigned", className: "border border-slate-300 bg-white text-slate-700 hover:bg-slate-100" },
};

export function InboxPage() {
  const queryClient = useQueryClient();
  const { data: requests = [], isLoading } = useQuery({
    queryKey: ["inbox"],
    queryFn: async () => (await api.get<BudgetRequest[]>("/budget-requests/inbox")).data,
  });

  const [expanded, setExpanded] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);

  const { data: allUsers = [] } = useQuery({
    queryKey: ["auth", "users"],
    queryFn: async () => (await api.get<DemoUser[]>("/auth/users")).data,
  });
  const [reassignTo, setReassignTo] = useState("");

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["inbox"] });
    queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
    queryClient.invalidateQueries({ queryKey: ["my-requests"] });
    setExpanded(null);
    setComment("");
    setReassignTo("");
    setError(null);
  };
  const decide = useMutation({
    mutationFn: async ({ request, decision }: { request: BudgetRequest; decision: "APPROVE" | "RETURN_PREVIOUS" | "RETURN_REQUESTOR" }) =>
      (await api.post(`/budget-requests/${request.id}/decision`, { decision, comment: comment || undefined })).data,
    onSuccess: refresh,
    onError: (err: any) => setError(err.response?.data?.error ?? "Action failed."),
  });
  const reassign = useMutation({
    mutationFn: async (request: BudgetRequest) => (await api.post(`/budget-requests/${request.id}/reassign`, { userId: reassignTo, comment: comment || undefined })).data,
    onSuccess: refresh,
    onError: (err: any) => setError(err.response?.data?.error ?? "Reassign failed."),
  });
  const cancel = useMutation({
    mutationFn: async (request: BudgetRequest) => (await api.post(`/budget-requests/${request.id}/cancel`, { comment: comment || undefined })).data,
    onSuccess: refresh,
    onError: (err: any) => setError(err.response?.data?.error ?? "Cancel failed."),
  });

  // "Approve Selected" - lets an approver proceed several requests at once
  // instead of one Review toggle at a time. Calls the same per-item
  // decideRequest as the single "Proceed to next stage" button above (via
  // POST /budget-requests/bulk-decision), so every normal check (role
  // assignment, due dates, the GAE forecast gate, the Budget-Officer-stage
  // block) still runs per item - a failing one is reported, not silently
  // skipped or force-approved.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkResult, setBulkResult] = useState<{ action: BulkAction; succeeded: string[]; failed: { id: string; error: string }[] } | null>(null);
  // Return / Cancel / Reassign on the selection first open a short panel for
  // the comment (and who to reassign to); Approve goes straight through.
  const [bulkMode, setBulkMode] = useState<Exclude<BulkAction, "APPROVE"> | null>(null);
  const [bulkComment, setBulkComment] = useState("");
  const [bulkAssignee, setBulkAssignee] = useState("");
  const [bulkError, setBulkError] = useState<string | null>(null);
  const bulkAct = useMutation({
    mutationFn: async (action: BulkAction) =>
      (
        await api.post<{ succeeded: string[]; failed: { id: string; error: string }[] }>("/budget-requests/bulk-decision", {
          ids: Array.from(selected),
          action,
          comment: action === "APPROVE" ? undefined : bulkComment.trim() || undefined,
          assigneeId: action === "REASSIGN" ? bulkAssignee : undefined,
        })
      ).data,
    onSuccess: (data, action) => {
      setBulkResult({ action, ...data });
      setSelected(new Set());
      setBulkMode(null);
      setBulkComment("");
      setBulkAssignee("");
      setBulkError(null);
      queryClient.invalidateQueries({ queryKey: ["inbox"] });
      queryClient.invalidateQueries({ queryKey: ["reviewed-by-me"] });
      queryClient.invalidateQueries({ queryKey: ["my-requests"] });
    },
    onError: (err: any) => setBulkError(err.response?.data?.error ?? "Action failed."),
  });
  function openBulk(mode: Exclude<BulkAction, "APPROVE">) {
    setBulkMode(bulkMode === mode ? null : mode);
    setBulkError(null);
  }
  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (isLoading) return <div className="text-sm text-slate-400">Loading…</div>;

  return (
    <div className="space-y-6">
      <PageHeader subtitle="Requests, headcount asks, forecast, and Revenue batch approvals waiting on your review." />
      <NotificationsSection />
      <MyReturnedRequestsSection />
      <HeadcountInboxSection />
      <Office365InboxSection />
      <MobilePhoneBudgetInboxSection />
      <ForecastInboxSection />
      <RevenueBatchInboxSection />
      <NewExpenseRequestsInboxSection />
      {bulkResult && (
        <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs">
          <div className="mb-1 font-medium text-emerald-700">
            {bulkResult.succeeded.length} request(s) {BULK_ACTIONS[bulkResult.action].done}.
          </div>
          {bulkResult.failed.length > 0 && (
            <>
              <div className="mb-1 font-medium text-red-700">
                {bulkResult.failed.length} couldn't be {BULK_ACTIONS[bulkResult.action].done}:
              </div>
              <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4 text-red-700">
                {bulkResult.failed.map((f) => {
                  const req = requests.find((r) => r.id === f.id);
                  return (
                    <li key={f.id}>
                      <span className="font-medium">{req ? requestLineDisplay(req).name : f.id}:</span> {f.error}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
      {requests.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white/60 p-6 text-center text-sm text-slate-400">Nothing waiting on you right now.</div>
      ) : (
        <div className="space-y-3">
          {bulkMode && selected.size > 0 && (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm shadow-sm">
              <div className="font-medium text-slate-700">
                {BULK_ACTIONS[bulkMode].label}: {selected.size} selected request(s)
              </div>
              {bulkMode === "REASSIGN" && (
                <div className="w-72">
                  <label className="mb-1 block text-xs font-medium text-slate-500">Reassign their current stage to</label>
                  <SearchableSelect placeholder="Search employees…" options={allUsers.filter((u) => u.isEmployee).map((u) => ({ value: u.id, label: u.name, sublabel: u.department?.name }))} value={bulkAssignee} onChange={setBulkAssignee} />
                </div>
              )}
              <label className="block text-xs font-medium text-slate-600">Comment{bulkMode === "RETURN_PREVIOUS" || bulkMode === "RETURN_REQUESTOR" ? " (required to return)" : " (optional)"}</label>
              <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={bulkComment} onChange={(e) => setBulkComment(e.target.value)} />
              {bulkError && <div className="text-red-700">{bulkError}</div>}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => bulkAct.mutate(bulkMode)}
                  disabled={bulkAct.isPending || (bulkMode === "REASSIGN" && !bulkAssignee) || ((bulkMode === "RETURN_PREVIOUS" || bulkMode === "RETURN_REQUESTOR") && !bulkComment.trim())}
                  className={`rounded px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${BULK_ACTIONS[bulkMode].className}`}
                >
                  {bulkAct.isPending ? "Working…" : `Confirm: ${BULK_ACTIONS[bulkMode].label}`}
                </button>
                <button type="button" onClick={() => setBulkMode(null)} className="text-xs text-slate-500 hover:text-slate-700">
                  Close
                </button>
              </div>
            </div>
          )}
          <DataTable
            rows={requests}
            columns={budgetRequestColumns}
            rowKey={(r) => r.id}
            exportName={`Inbox - Budget Requests - ${new Date().toISOString().slice(0, 10)}`}
            exportTitle="Inbox - Budget Requests waiting on your review"
            emptyText="Nothing waiting on you right now."
            toolbar={
              <>
                <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">{requests.length}</span>
                <h2 className="text-sm font-semibold tracking-wide text-emerald-800">Budget Requests</h2>
                {selected.size > 0 && (
                  <>
                    <button
                      onClick={() => bulkAct.mutate("APPROVE")}
                      disabled={bulkAct.isPending}
                      className="rounded bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                    >
                      {bulkAct.isPending && bulkAct.variables === "APPROVE" ? "Approving…" : `Approve Selected (${selected.size})`}
                    </button>
                    {(["RETURN_PREVIOUS", "RETURN_REQUESTOR", "CANCEL", "REASSIGN"] as const).map((mode) => (
                      <button
                        key={mode}
                        onClick={() => openBulk(mode)}
                        disabled={bulkAct.isPending}
                        className={`rounded px-3 py-1 text-xs font-medium disabled:opacity-50 ${bulkMode === mode ? "ring-2 ring-offset-1 ring-slate-400 " : ""}${BULK_ACTIONS[mode].className}`}
                      >
                        {BULK_ACTIONS[mode].label}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(new Set());
                        setBulkMode(null);
                      }}
                      className="text-xs text-slate-500 hover:text-slate-700"
                    >
                      Clear selection
                    </button>
                  </>
                )}
              </>
            }
            leading={{
              header: (visible) => {
                const allOn = visible.length > 0 && visible.every((r) => selected.has(r.id));
                return (
                  <input
                    type="checkbox"
                    aria-label="Select all shown requests"
                    title="Select every request shown (after filters)"
                    checked={allOn}
                    onChange={() => setSelected(allOn ? new Set() : new Set(visible.map((r) => r.id)))}
                  />
                );
              },
              cell: (r) => (
                <div className="flex items-center gap-2">
                  <input type="checkbox" aria-label={`Select ${r.ticketNumber ?? "request"}`} checked={selected.has(r.id)} onChange={() => toggleSelected(r.id)} />
                  <button
                    onClick={() => {
                      setExpanded(expanded === r.id ? null : r.id);
                      setComment("");
                      setError(null);
                    }}
                    className="rounded border border-slate-300 bg-white px-2 py-1 text-xs hover:bg-slate-100"
                  >
                    {expanded === r.id ? "Close" : "Review"}
                  </button>
                </div>
              ),
            }}
            rowClassName={(r, i) => (expanded === r.id || selected.has(r.id) ? "bg-emerald-50/70" : i % 2 === 1 ? "bg-slate-50/60" : "")}
            expanded={(r) => {
            if (expanded !== r.id) return null;
            const nav = r as BudgetRequest & { nextStage?: string | null; previousStage?: string | null };
            const busy = decide.isPending || reassign.isPending || cancel.isPending;
            return (
                  <div className="space-y-2 text-sm">
                    <div className="text-slate-600">{r.businessJustification}</div>
                    {(r.requestCategory === "NPC" || r.requestCategory === "GAE") && (
                      <div className="max-w-xl">
                        <RequestBudgetSummary requestId={r.id} />
                      </div>
                    )}
                    <div className="text-xs text-slate-500">
                      If you proceed, this moves to: <span className="font-medium text-slate-700">{nav.nextStage ? StageLabel(nav.nextStage) : "Finalize & Upload"}</span>
                      {(r.nextPendingReviewers ?? []).length > 0 && <span> — {r.nextPendingReviewers!.join(", ")}</span>}
                    </div>
                    {r.uploadLineIds && <div className="text-xs text-slate-500">Approved as one template: every action here applies to all {r.uploadLineIds.length.toLocaleString()} CC-GL lines.</div>}
                    <DecisionHistoryList decisions={r.reviewDecisions} />
                    <label className="block text-xs font-medium text-slate-600">Comment (required to return)</label>
                    <textarea className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
                    {error && <div className="text-red-700">{error}</div>}
                    <div className="flex flex-wrap items-center gap-2">
                      <button onClick={() => decide.mutate({ request: r, decision: "APPROVE" })} disabled={busy} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50">
                        Proceed to next stage
                      </button>
                      <button onClick={() => decide.mutate({ request: r, decision: "RETURN_PREVIOUS" })} disabled={busy} className="rounded bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50">
                        {nav.previousStage ? `Return to ${StageLabel(nav.previousStage)}` : "Return to requestor"}
                      </button>
                      {nav.previousStage && (
                        <button onClick={() => decide.mutate({ request: r, decision: "RETURN_REQUESTOR" })} disabled={busy} className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50">
                          Return to requestor
                        </button>
                      )}
                      <button onClick={() => cancel.mutate(r)} disabled={busy} className="rounded border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                        Cancel ticket
                      </button>
                    </div>
                    <div className="flex flex-wrap items-end gap-2 border-t border-slate-100 pt-2">
                      <div className="w-64">
                        <label className="mb-1 block text-xs font-medium text-slate-500">Reassign this stage to</label>
                        <SearchableSelect placeholder="Search employees…" options={allUsers.filter((u) => u.isEmployee).map((u) => ({ value: u.id, label: u.name, sublabel: u.department?.name }))} value={reassignTo} onChange={setReassignTo} />
                      </div>
                      <button onClick={() => reassign.mutate(r)} disabled={busy || !reassignTo} className="rounded border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50">
                        Reassign
                      </button>
                    </div>
                  </div>
            );
            }}
          />
        </div>
      )}
      <ReviewHistorySection />
    </div>
  );
}
