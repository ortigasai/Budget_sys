import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ExpenseLineItem } from "../../api/client";
import { SearchableSelect } from "../../components/SearchableSelect";

type RetiredItem = ExpenseLineItem & { openRequestCount: number };

const itemLabel = (i: ExpenseLineItem) => `${i.budgetCode ?? "No code"} — ${i.name}${i.company ? ` / ${i.company.code}` : ""}`;

// Line items no longer on the standard list (dropped or renamed in a catalog
// upload, or removed by hand) that open requests still point at - those
// requests keep the old name and budget code until they're moved onto the
// item's replacement here.
export function RetiredLineItemsSection({ catalog }: { catalog: ExpenseLineItem[] }) {
  const queryClient = useQueryClient();
  const { data: retired = [] } = useQuery({
    queryKey: ["expense-line-items", "retired-in-use"],
    queryFn: async () => (await api.get<RetiredItem[]>("/admin/expense-line-items/retired-in-use")).data,
  });
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const move = useMutation({
    mutationFn: async (item: RetiredItem) =>
      (await api.post<{ moved: number; target: { name: string; budgetCode: string | null } }>(`/admin/expense-line-items/${item.id}/move-requests`, { targetId: targets[item.id] })).data,
    onSuccess: (data, item) => {
      setMessage({ ok: true, text: `Moved ${data.moved} request(s) from "${item.name}" to "${data.target.name}" (${data.target.budgetCode ?? "no budget code"}).` });
      queryClient.invalidateQueries({ queryKey: ["expense-line-items"] });
    },
    onError: (err: any) => setMessage({ ok: false, text: err.response?.data?.error ?? "Failed to move the requests." }),
  });

  if (retired.length === 0) return null;

  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
      <h2 className="text-sm font-semibold text-amber-800">Retired line items still used by requests</h2>
      <p className="mt-1 text-xs text-amber-800">
        These are no longer on the standard list, but submitted requests still use them, so those requests still show the old name and budget code. Pick each one's replacement and click Move.
      </p>
      {message && <div className={`mt-2 text-xs ${message.ok ? "text-emerald-700" : "text-red-600"}`}>{message.text}</div>}
      <table className="mt-3 w-full text-sm">
        <thead className="text-left text-xs text-amber-900">
          <tr>
            <th className="py-1 pr-3 font-medium">Old Budget Code</th>
            <th className="py-1 pr-3 font-medium">Expense Category / Line Item</th>
            <th className="py-1 pr-3 font-medium">Centralized Department</th>
            <th className="py-1 pr-3 text-right font-medium">Open Requests</th>
            <th className="w-[38%] py-1 pr-3 font-medium">Replacement</th>
            <th className="py-1" />
          </tr>
        </thead>
        <tbody>
          {retired.map((item) => {
            // Same department's items first - that's almost always where the replacement is.
            const options = [...catalog]
              .sort((a, b) => Number(b.ownerDepartmentId === item.ownerDepartmentId) - Number(a.ownerDepartmentId === item.ownerDepartmentId))
              .map((i) => ({ value: i.id, label: itemLabel(i), sublabel: `${i.category} · ${i.ownerDepartment?.name ?? "—"}` }));
            return (
              <tr key={item.id} className="border-t border-amber-200 align-top">
                <td className="py-2 pr-3 font-mono text-xs text-slate-700">{item.budgetCode ?? "—"}</td>
                <td className="py-2 pr-3">
                  <div className="text-xs text-slate-500">{item.category}</div>
                  <div>
                    {item.name}
                    {item.company ? ` / ${item.company.code}` : ""}
                  </div>
                </td>
                <td className="py-2 pr-3">{item.ownerDepartment?.name ?? "—"}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{item.openRequestCount}</td>
                <td className="py-2 pr-3">
                  <SearchableSelect placeholder="Search the current catalog…" options={options} value={targets[item.id] ?? ""} onChange={(v) => setTargets({ ...targets, [item.id]: v })} />
                </td>
                <td className="py-2 text-right">
                  <button
                    onClick={() => {
                      const target = catalog.find((i) => i.id === targets[item.id]);
                      if (target && window.confirm(`Move ${item.openRequestCount} request(s) from "${item.name}" (${item.budgetCode ?? "no code"}) to "${target.name}" (${target.budgetCode ?? "no code"})?`)) {
                        setMessage(null);
                        move.mutate(item);
                      }
                    }}
                    disabled={!targets[item.id] || move.isPending}
                    className="rounded bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                  >
                    Move
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
