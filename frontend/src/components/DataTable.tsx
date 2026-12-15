import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import { SortableHeader } from "./SortableHeader";
import { ColumnFilterCell, FilterStatus } from "./ColumnFilters";
import { useColumnFilters } from "../lib/useColumnFilters";
import { useTableSort } from "../lib/useTableSort";
import { exportTableToExcel } from "../api/client";

export interface DataColumn<T> {
  key: string;
  label: string;
  numeric?: boolean;
  // The cell's plain value - used for the column filter, sorting and the
  // Excel export.
  value: (row: T) => string | number | null;
  // What the cell shows on screen; defaults to the value ("—" when empty).
  render?: (row: T) => ReactNode;
  className?: string;
}

const PAGE = 200;

function plain(v: string | number | null) {
  if (v === null || v === "") return "—";
  return typeof v === "number" ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : v;
}

// A table in the My Requests style: click a header to sort, a filter box
// under every column, "Showing X of Y", and Export to Excel of exactly the
// rows shown. Optional extra columns at either end (a checkbox, a Review
// button) and an expandable panel under a row.
export function DataTable<T>({
  rows,
  columns,
  rowKey,
  exportName,
  exportTitle,
  leading,
  trailing,
  expanded,
  rowClassName,
  toolbar,
  totals,
  emptyText = "Nothing to show.",
}: {
  rows: T[];
  columns: DataColumn<T>[];
  rowKey: (row: T) => string;
  exportName: string;
  exportTitle?: string;
  leading?: { header: (visible: T[]) => ReactNode; cell: (row: T) => ReactNode };
  trailing?: { header?: ReactNode; cell: (row: T) => ReactNode };
  expanded?: (row: T) => ReactNode | null;
  rowClassName?: (row: T, index: number) => string;
  toolbar?: ReactNode;
  // Column keys to total in a "Total" row under the table - totals of the
  // rows shown (after filters), also added to the Excel export.
  totals?: string[];
  emptyText?: string;
}) {
  const getValue = useCallback((row: T, key: string) => columns.find((c) => c.key === key)?.value(row) ?? null, [columns]);
  const { filtered, filters, setFilter, clearFilters, activeCount } = useColumnFilters(rows, getValue);
  const { sorted, sortKey, sortDir, toggle } = useTableSort(filtered, getValue);
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [filters, sortKey, sortDir]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  async function exportExcel() {
    setExporting(true);
    setExportError(null);
    try {
      await exportTableToExcel({
        filename: exportName,
        sheetName: exportName.slice(0, 31),
        title: exportTitle ?? exportName,
        columns: columns.map((c) => ({ header: c.label, numeric: c.numeric })),
        rows: [...sorted.map((r) => columns.map((c) => c.value(r))), ...(totalRow ? [totalRow] : [])],
      });
    } catch {
      setExportError("Could not export to Excel. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  const span = columns.length + (leading ? 1 : 0) + (trailing ? 1 : 0);
  const shown = sorted.slice(0, limit);
  const totalOf = (c: DataColumn<T>) => sorted.reduce((sum, r) => {
    const v = c.value(r);
    return sum + (typeof v === "number" ? v : 0);
  }, 0);
  const totalRow = totals && totals.length > 0 ? columns.map((c, i) => (totals.includes(c.key) ? totalOf(c) : i === 0 ? "Total" : null)) : null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {toolbar}
        <div className="ml-auto flex items-center gap-3">
          {exportError && <span className="text-xs text-red-700">{exportError}</span>}
          <button
            type="button"
            onClick={exportExcel}
            disabled={exporting || sorted.length === 0}
            className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
          >
            {exporting ? "Exporting…" : "Export to Excel"}
          </button>
        </div>
      </div>
      <FilterStatus count={filtered.length} total={rows.length} activeCount={activeCount} onClear={clearFilters} />
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white shadow-sm">
        <table className="w-full text-sm">
          <thead className="bg-emerald-50 text-left text-xs tracking-wide text-emerald-800">
            <tr>
              {leading && (
                <th rowSpan={2} className="w-8 px-3 py-2 align-middle">
                  {leading.header(sorted)}
                </th>
              )}
              {columns.map((c) => (
                <SortableHeader key={c.key} label={c.label} sortKey={c.key} activeKey={sortKey} dir={sortDir} onToggle={toggle} align={c.numeric ? "right" : "left"} className="whitespace-nowrap px-3 py-2" />
              ))}
              {trailing && (
                <th rowSpan={2} className="px-3 py-2 align-middle">
                  {trailing.header}
                </th>
              )}
            </tr>
            <tr className="border-t border-emerald-100 bg-white">
              {columns.map((c) => (
                <ColumnFilterCell key={c.key} columnKey={c.key} label={c.label} numeric={c.numeric} filters={filters} onChange={setFilter} className="min-w-[6rem]" />
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={span} className="px-4 py-6 text-center text-sm text-slate-400">
                  {rows.length === 0 ? emptyText : "No rows match the filters."}
                </td>
              </tr>
            )}
            {shown.map((row, i) => {
              const panel = expanded?.(row);
              return (
                <Fragment key={rowKey(row)}>
                  <tr className={`border-t border-slate-100 align-top ${rowClassName?.(row, i) ?? (i % 2 === 1 ? "bg-slate-50/60" : "")}`}>
                    {leading && <td className="w-8 px-3 py-2">{leading.cell(row)}</td>}
                    {columns.map((c) => (
                      <td key={c.key} className={`px-3 py-2 ${c.numeric ? "whitespace-nowrap text-right" : ""} ${c.className ?? ""}`}>
                        {c.render ? c.render(row) : plain(c.value(row))}
                      </td>
                    ))}
                    {trailing && <td className="whitespace-nowrap px-3 py-2 text-right">{trailing.cell(row)}</td>}
                  </tr>
                  {panel && (
                    <tr className="border-t border-slate-100 bg-emerald-50/30">
                      <td colSpan={span} className="px-4 py-3">
                        {panel}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          {totalRow && sorted.length > 0 && (
            <tfoot>
              <tr className="border-t border-slate-200 bg-slate-50 font-semibold text-slate-800">
                {leading && <td />}
                {columns.map((c, i) => (
                  <td key={c.key} className={`px-3 py-2 ${c.numeric ? "whitespace-nowrap text-right" : ""}`}>
                    {typeof totalRow[i] === "number" ? (totalRow[i] as number).toLocaleString(undefined, { maximumFractionDigits: 0 }) : totalRow[i]}
                  </td>
                ))}
                {trailing && <td />}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {sorted.length > limit && (
        <button type="button" onClick={() => setLimit((l) => l + PAGE)} className="text-xs font-medium text-emerald-700 hover:underline">
          Show {Math.min(PAGE, sorted.length - limit)} more (of {sorted.length - limit} not shown) — Export to Excel always includes every row
        </button>
      )}
    </div>
  );
}
