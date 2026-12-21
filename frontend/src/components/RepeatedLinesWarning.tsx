import type { RepeatedUploadLines } from "../api/client";

const peso = (n: number) => `₱${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const lineCount = (n: number) => `${n.toLocaleString()} line${n === 1 ? "" : "s"}`;

// An SBU template upload whose lines another upload already sent for review -
// usually the same file uploaded twice. Nothing is blocked.
export function RepeatedLinesWarning({ repeated, rowCount, submitted, howToCancel }: { repeated: RepeatedUploadLines | null; rowCount: number; submitted: boolean; howToCancel: string }) {
  if (!repeated) return null;
  return (
    <div role="alert" className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
      <span className="font-semibold">Possible double upload:</span> {repeated.lines.toLocaleString()} of this upload's {lineCount(rowCount)} {repeated.lines === 1 ? "has" : "have"} the same Cost Center and GL Account as lines already in review or approved
      {repeated.sameAmountLines > 0 && ` (${repeated.sameAmountLines === repeated.lines ? "all" : repeated.sameAmountLines.toLocaleString()} with the same amount)`}:
      <ul className="ml-4 mt-1 list-disc">
        {repeated.uploads.map((u, i) => (
          <li key={i}>
            Ticket <span className="font-semibold">{u.ticketNumber ?? "—"}</span> by {u.uploadedBy} — {lineCount(u.lines)}, {peso(u.amount)}
          </li>
        ))}
      </ul>
      <div className="mt-1">
        {submitted
          ? `These lines are being counted twice. If it's the same budget, ${howToCancel}`
          : "Submitting this upload would count them twice. If it's the same budget, don't submit it. If it's an additional budget, you can go ahead."}
      </div>
    </div>
  );
}
