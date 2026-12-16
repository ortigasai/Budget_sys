-- One upload file = one Ticket #. New GAE, NPC and Revenue uploads already
-- work this way (and SBU uploads since 20261214090000); this gives the rows
-- of uploads made before that their upload's first Ticket #.
-- The number a request had until now is kept in "previousTicketNumber".
ALTER TABLE "BudgetRequest" ADD COLUMN "previousTicketNumber" TEXT;

UPDATE "BudgetRequest" br
SET "previousTicketNumber" = br."ticketNumber",
    "ticketNumber" = first."ticketNumber"
FROM (
  SELECT DISTINCT ON (r."bulkUploadBatchId") r."bulkUploadBatchId", r."ticketNumber"
  FROM "BudgetRequest" r
  WHERE r."bulkUploadBatchId" IS NOT NULL
    AND r."ticketNumber" IS NOT NULL
  -- Shortest first, so BS-27-9 comes before BS-27-10.
  ORDER BY r."bulkUploadBatchId", length(r."ticketNumber"), r."ticketNumber"
) first
WHERE br."bulkUploadBatchId" = first."bulkUploadBatchId"
  AND br."ticketNumber" IS DISTINCT FROM first."ticketNumber";
