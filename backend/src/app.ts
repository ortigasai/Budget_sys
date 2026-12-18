import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import path from "node:path";
import { requireAccess, resolveUser } from "./middleware/auth";
import { authRouter } from "./routes/auth";
import { adminRouter } from "./routes/admin";
import { forecastRouter } from "./routes/forecast";
import { dashboardRouter } from "./routes/dashboard";
import { budgetRequestsRouter } from "./routes/budgetRequests";
import { bulkUploadRouter } from "./routes/bulkUpload";
import { revenueBatchesRouter } from "./routes/revenueBatches";
import { createSbuBatchRouter, doeBatchesRouter } from "./routes/doeBatches";
import { RequestCategory } from "@prisma/client";
import { additionalHeadcountRouter } from "./routes/additionalHeadcount";
import { manpowerRouter } from "./routes/manpower";
import { approvedBudgetRouter } from "./routes/approvedBudget";
import { newExpenseRequestsRouter } from "./routes/newExpenseRequests";
import { exportTableRouter } from "./routes/exportTable";
import { notificationsRouter } from "./routes/notifications";
import { safeJsonReplacer } from "./lib/jsonSafety";

export function createApp() {
  const app = express();
  // Strips passwordHash (and similar) from every res.json() body.
  app.set("json replacer", safeJsonReplacer);

  app.use(cors());
  // Table exports post every row the page shows, so they get a larger limit.
  const jsonDefault = express.json({ limit: "2mb" });
  const jsonExport = express.json({ limit: "25mb" });
  app.use((req, res, next) => (req.path.startsWith("/api/export/") ? jsonExport : jsonDefault)(req, res, next));
  app.use(resolveUser);

  app.use(
    "/uploads",
    express.static(path.resolve(process.env.UPLOAD_DIR ?? "./uploads"))
  );

  app.get("/api/health", (_req, res) => res.json({ ok: true }));

  app.use("/api/auth", authRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/forecast", requireAccess("forecast.gae", "forecast.doe", "forecast.commission", "forecast.revenue", "forecast.cos", "forecast.da", "forecast.interest", "forecast.npc"), forecastRouter);
  app.use("/api/dashboard", dashboardRouter);
  // Mounted before budgetRequestsRouter so its more specific paths (e.g.
  // /bulk-upload/template) are never shadowed by budgetRequestsRouter's
  // catch-all GET "/:id".
  app.use("/api/budget-requests", bulkUploadRouter);
  app.use("/api/budget-requests", budgetRequestsRouter);
  app.use("/api/revenue-batches", revenueBatchesRouter);
  app.use("/api/doe-batches", doeBatchesRouter);
  app.use("/api/commission-batches", createSbuBatchRouter(RequestCategory.COMMISSION));
  app.use("/api/cost-of-sales-batches", createSbuBatchRouter(RequestCategory.COST_OF_SALES));
  app.use("/api/depreciation-amortization-batches", createSbuBatchRouter(RequestCategory.DEPRECIATION_AMORTIZATION));
  app.use("/api/interest-expense-batches", createSbuBatchRouter(RequestCategory.INTEREST_EXPENSE));
  app.use("/api/additional-headcount", additionalHeadcountRouter);
  app.use("/api/manpower", manpowerRouter);
  app.use("/api/approved-budget", approvedBudgetRouter);
  app.use("/api/new-expense-requests", newExpenseRequestsRouter);
  app.use("/api/export", exportTableRouter);
  app.use("/api/notifications", notificationsRouter);

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status((err as any).statusCode ?? 500).json({ error: err.message ?? "Internal server error" });
  });

  return app;
}
