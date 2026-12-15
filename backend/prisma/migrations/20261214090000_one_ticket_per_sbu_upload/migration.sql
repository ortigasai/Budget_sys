-- Every line of one SBU template upload (DOE, Commission, Cost of Sales,
-- D&A, Interest) now shares the upload's single Ticket #, so the Ticket #
-- is no longer unique per request.
ALTER TABLE "BudgetRequest" DROP CONSTRAINT IF EXISTS "BudgetRequest_ticketNumber_key";
DROP INDEX IF EXISTS "BudgetRequest_ticketNumber_key";

-- Existing uploads: give every line the upload's first Ticket #.
UPDATE "BudgetRequest" br
SET "ticketNumber" = first."ticketNumber"
FROM (
  SELECT DISTINCT ON (r."bulkUploadBatchId") r."bulkUploadBatchId", r."ticketNumber"
  FROM "BudgetRequest" r
  JOIN "BulkUploadBatch" b ON b."id" = r."bulkUploadBatchId"
  WHERE b."sbu" IS NOT NULL
    AND r."requestCategory" IN ('DOE', 'COMMISSION', 'COST_OF_SALES', 'DEPRECIATION_AMORTIZATION', 'INTEREST_EXPENSE')
    AND r."ticketNumber" IS NOT NULL
  ORDER BY r."bulkUploadBatchId", length(r."ticketNumber"), r."ticketNumber"
) first
WHERE br."bulkUploadBatchId" = first."bulkUploadBatchId"
  AND br."requestCategory" IN ('DOE', 'COMMISSION', 'COST_OF_SALES', 'DEPRECIATION_AMORTIZATION', 'INTEREST_EXPENSE');
