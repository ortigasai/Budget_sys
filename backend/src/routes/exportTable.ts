import { Router } from "express";
import ExcelJS from "exceljs";
import { z } from "zod";
import { asyncHandler } from "../asyncHandler";
import { requireAuth } from "../middleware/auth";
import { HttpError } from "../httpError";

// "Export to Excel" for on-screen tables (e.g. the Inbox): the page sends the
// rows it is showing - already filtered and sorted the way the user set them -
// and gets the same rows back as an .xlsx. It only turns data the user already
// has into a file, so any signed-in user may call it.
export const exportTableRouter = Router();

const cell = z.union([z.string().max(10_000), z.number(), z.null()]);
const schema = z.object({
  filename: z.string().trim().min(1).max(150),
  sheetName: z.string().trim().min(1).max(31).optional(),
  title: z.string().max(300).optional(),
  // Replaces "N row(s)" on the line under the title.
  note: z.string().max(300).optional(),
  columns: z
    .array(
      z.object({
        header: z.string().max(100),
        numeric: z.boolean().optional(),
        // Values are fractions (0.25 = 25%), shown with one decimal.
        percent: z.boolean().optional(),
        width: z.number().min(4).max(80).optional(),
      })
    )
    .min(1)
    .max(40),
  rows: z.array(z.array(cell)).max(50_000),
  // Indexes into `rows`: total lines (bold, shaded) and extra header lines,
  // e.g. a second table's own header when two tables share one sheet.
  boldRows: z.array(z.number().int().min(0)).max(50_000).optional(),
  headerRows: z.array(z.number().int().min(0)).max(1_000).optional(),
  // Off when the sheet holds more than one table, where one filter row
  // across all of them would mislead.
  autoFilter: z.boolean().optional(),
});

function styleAsHeader(row: ExcelJS.Row) {
  row.font = { bold: true, color: { argb: "FF065F46" } };
  row.eachCell((c) => {
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFECFDF5" } };
    c.border = { bottom: { style: "thin", color: { argb: "FFA7F3D0" } } };
  });
}

exportTableRouter.post(
  "/table",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "The export data is not valid.");
    const { filename, sheetName, title, note, columns, rows, boldRows, headerRows, autoFilter } = parsed.data;

    const workbook = new ExcelJS.Workbook();
    // Sheet names can't contain : \ / ? * [ ]
    const sheet = workbook.addWorksheet((sheetName ?? "Sheet1").replace(/[:\\/?*[\]]/g, " "));
    if (title) {
      sheet.addRow([title]).font = { bold: true, size: 13 };
      sheet.addRow([`Exported ${new Date().toLocaleString("en-PH", { timeZone: "Asia/Manila" })} · ${note ?? `${rows.length} row(s)`}`]).font = { italic: true, color: { argb: "FF64748B" } };
      sheet.addRow([]);
    }
    const header = sheet.addRow(columns.map((c) => c.header));
    styleAsHeader(header);
    const bold = new Set(boldRows ?? []);
    const headers = new Set(headerRows ?? []);
    // Cells are written as plain values (strings stay strings), so text that
    // starts with "=" is never treated as a formula.
    rows.forEach((r, idx) => {
      const row = sheet.addRow(columns.map((_, i) => r[i] ?? null));
      if (headers.has(idx)) {
        styleAsHeader(row);
      } else if (bold.has(idx)) {
        row.font = { bold: true, color: { argb: "FF164B33" } };
        row.eachCell({ includeEmpty: true }, (c, col) => {
          if (col <= columns.length) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEDF6F1" } };
        });
      }
    });
    sheet.views = [{ state: "frozen", ySplit: header.number }];
    if (autoFilter !== false) {
      sheet.autoFilter = { from: { row: header.number, column: 1 }, to: { row: header.number, column: columns.length } };
    }

    columns.forEach((c, i) => {
      const col = sheet.getColumn(i + 1);
      if (c.percent) col.numFmt = "0.0%;-0.0%;-";
      else if (c.numeric) col.numFmt = "#,##0;(#,##0);-";
      const longest = Math.max(c.header.length, ...rows.slice(0, 500).map((r) => String(r[i] ?? "").length));
      col.width = c.width ?? Math.min(60, Math.max(10, longest + 2));
    });
    // The title row shouldn't stretch column A.
    if (title) sheet.getCell("A1").alignment = { wrapText: false };

    const safeName = filename.replace(/[^\w .&()-]/g, "_").replace(/\.xlsx$/i, "") + ".xlsx";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    await workbook.xlsx.write(res);
    res.end();
  })
);
