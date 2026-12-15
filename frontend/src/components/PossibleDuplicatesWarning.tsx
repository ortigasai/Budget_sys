import { Link } from "react-router-dom";
import { STAGE_LABELS } from "./StatusBadge";

// One existing request a new/this request may duplicate - see the backend's
// lib/duplicateRequests.ts for what counts (same department + fiscal year +
// GAE line item, or NPC project title + SBU; not cancelled or rejected).
export interface DuplicateMatch {
  id: string;
  ticketNumber: string | null;
  currentStage: string;
  proposedAmount: number;
  createdByName: string;
  createdAt: string;
}

// A warning only - nothing is blocked, since a second request for the same
// item can be legitimate.
export function PossibleDuplicatesWarning({ matches, intro }: { matches: DuplicateMatch[]; intro: string }) {
  if (matches.length === 0) return null;
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
      <div className="mb-1 font-semibold">⚠ Possible duplicate</div>
      <div className="mb-1">{intro}</div>
      <ul className="list-disc space-y-0.5 pl-4">
        {matches.map((m) => <DuplicateLine key={m.id} m={m} />)}
      </ul>
    </div>
  );
}

export function DuplicateLine({ m }: { m: DuplicateMatch }) {
  return (
    <li>
      <Link to={`/requests/${m.id}`} className="font-medium text-amber-900 underline hover:text-amber-700">
        {m.ticketNumber ? `Ticket #${m.ticketNumber}` : "Request"}
      </Link>{" "}
      — {STAGE_LABELS[m.currentStage] ?? m.currentStage} · {m.proposedAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })} · by {m.createdByName} on{" "}
      {new Date(m.createdAt).toLocaleDateString()}
    </li>
  );
}
