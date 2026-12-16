import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../api/client";

interface CompanyTotals {
  fiscalYear: number;
  gae: { departmentCount: number; cap: number; actualsYtd2026: number; remainingForecast2026: number; portalRequests: number; remainingPool: number; boardApproved: number | null };
  npc: { boardApproved: number | null; approved: number; proposed: number; requestCount: number; available: number };
  sbu: { category: string; boardApproved: number | null; approved: number; proposed: number; requestCount: number; available: number }[];
}

export const SBU_CATEGORY_LABELS: Record<string, string> = {
  DOE: "Direct Operating Expenses (DOE)",
  COMMISSION: "Commission",
  REVENUE: "Revenue",
  COST_OF_SALES: "Cost of Sales",
  DEPRECIATION_AMORTIZATION: "Depreciation & Amortization",
  INTEREST_EXPENSE: "Interest Expense",
};

const peso = (n: number) => (n < 0 ? `(${Math.round(-n).toLocaleString()})` : Math.round(n).toLocaleString());

const TONES = {
  slate: "border-slate-200 bg-slate-50 text-slate-800",
  blue: "border-blue-200 bg-blue-50 text-blue-800",
  emerald: "border-emerald-200 bg-emerald-50 text-emerald-800",
  amber: "border-amber-200 bg-amber-50 text-amber-800",
  red: "border-red-200 bg-red-50 text-red-700",
};

// A number in the SBU Budget table that opens the requests behind it; plain
// text when there are none.
function DrillLink({ to, show, children }: { to: string; show: boolean; children: string }) {
  if (!show) return <>{children}</>;
  return (
    <Link to={to} className="underline decoration-dotted underline-offset-2 hover:decoration-solid" title="View the requests">
      {children}
    </Link>
  );
}

function Tile({ label, value, tone, note, link }: { label: string; value: string; tone: keyof typeof TONES; note?: string; link?: { to: string; label: string } }) {
  return (
    <div className={`rounded-lg border p-3 ${TONES[tone]}`}>
      <div className="text-xs font-semibold tracking-wide opacity-70">{label}</div>
      <div className="mt-1 text-lg font-bold">{value}</div>
      {note && <div className="mt-1.5 text-[11px] leading-snug text-slate-500">{note}</div>}
      {link && (
        <Link to={link.to} className="mt-1.5 inline-block text-[11px] font-semibold text-emerald-700 hover:underline">
          {link.label} →
        </Link>
      )}
    </div>
  );
}

// The Budget Officer's Home page: company-wide GAE and NPC totals (see
// GET /dashboard/totals) in place of a single department's Cap & Pool card.
export function CompanyTotalsWidget({ fiscalYear }: { fiscalYear: number }) {
  const { data, isLoading } = useQuery({
    queryKey: ["dashboard", "totals", fiscalYear],
    queryFn: async () => (await api.get<CompanyTotals>("/dashboard/totals", { params: { fiscalYear } })).data,
  });
  if (isLoading || !data) return <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-400">Loading…</div>;
  const { gae, npc } = data;
  const npcRequests = npc.approved + npc.proposed;

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Total GAE - Budget Cap &amp; Pool</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile
            label={`${fiscalYear} GAE Budget Cap`}
            value={peso(gae.cap)}
            tone="slate"
            note={`${gae.departmentCount} centralized departments: (${peso(gae.actualsYtd2026)} YTD Actuals + ${peso(gae.remainingForecast2026)} Remaining Forecast) x each department's growth rate`}
            link={{ to: "/forecast?category=GAE", label: "View Forecast" }}
          />
          <Tile
            label={`${fiscalYear} GAE Portal Approved and Pending Requests`}
            value={peso(gae.portalRequests)}
            tone="blue"
            link={{ to: `/dashboard/totals/requests?fiscalYear=${fiscalYear}&category=GAE`, label: "View Requests" }}
          />
          <Tile label="Remaining GAE Pool" value={peso(gae.remainingPool)} tone={gae.remainingPool < 0 ? "red" : "emerald"} />
          <Tile
            label="Board-Approved G&A"
            value={gae.boardApproved === null ? "Not set" : peso(gae.boardApproved)}
            tone="amber"
            link={{ to: "/step5?category=SBU", label: "Consolidated Board-Approved P&L" }}
          />
        </div>
      </section>

      <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Total NPC - Board-Approved Budget</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile
            label={`${fiscalYear} Board-Approved NPC Budget`}
            value={npc.boardApproved === null ? "Not set" : peso(npc.boardApproved)}
            tone="slate"
            note="All NPC SBUs, Original + Additions/Reductions"
            link={{ to: "/step5?category=NPC", label: "Board-Approved NPC Budget" }}
          />
          <Tile
            label="Total Approved and Proposed"
            value={peso(npcRequests)}
            tone="blue"
            note={`${npc.requestCount} NPC request(s), net of budget cuts - ${peso(npc.approved)} fully approved`}
            link={{ to: `/dashboard/totals/requests?fiscalYear=${fiscalYear}&category=NPC`, label: "View Requests" }}
          />
          <Tile label="Available NPC Budget" value={peso(npc.available)} tone={npc.available < 0 ? "red" : "emerald"} />
          <Tile label="Proposed (in review)" value={peso(npc.proposed)} tone="amber" />
        </div>
      </section>

      {/* One line per SBU Budget Upload Template category, all SBUs added up -
          same measures as the NPC tiles above. */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-700">SBU Budget - Board-Approved Budget</h2>
          <Link to="/step5?category=SBU" className="text-[11px] font-semibold text-emerald-700 hover:underline">
            Consolidated Board-Approved P&amp;L →
          </Link>
        </div>
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                <th className="px-3 py-2 text-left font-semibold">Category</th>
                <th className="px-3 py-2 text-right font-semibold">{fiscalYear} Board-Approved</th>
                <th className="px-3 py-2 text-right font-semibold text-blue-800">Total Approved and Proposed</th>
                <th className="px-3 py-2 text-right font-semibold text-emerald-800">Available</th>
                <th className="px-3 py-2 text-right font-semibold text-amber-800">Proposed (in review)</th>
                <th className="px-3 py-2 text-right font-semibold"># Requests</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {data.sbu.map((c) => {
                const to = `/dashboard/totals/sbu-requests?fiscalYear=${fiscalYear}&category=${c.category}`;
                return (
                <tr key={c.category} className="border-t border-slate-100">
                  <td className="px-3 py-2 text-slate-700">{SBU_CATEGORY_LABELS[c.category] ?? c.category}</td>
                  <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-800">{c.boardApproved === null ? "Not set" : peso(c.boardApproved)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-blue-800">
                    <DrillLink to={to} show={c.requestCount > 0}>{peso(c.approved + c.proposed)}</DrillLink>
                  </td>
                  <td className={`px-3 py-2 text-right font-semibold tabular-nums ${c.available < 0 ? "text-red-700" : "text-emerald-800"}`}>{peso(c.available)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-amber-800">
                    <DrillLink to={`${to}&status=review`} show={c.proposed !== 0}>{peso(c.proposed)}</DrillLink>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                    <DrillLink to={to} show={c.requestCount > 0}>{c.requestCount.toLocaleString()}</DrillLink>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <Link to={to} className="text-[11px] font-semibold text-emerald-700 hover:underline">
                      View Details →
                    </Link>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-1.5 text-[11px] leading-snug text-slate-500">
          All SBUs added up. Requests are net of budget cuts; drafts, returned, disapproved and cancelled ones aren't counted. Available is Board-Approved less Total Approved and Proposed.
        </p>
      </section>
    </div>
  );
}
