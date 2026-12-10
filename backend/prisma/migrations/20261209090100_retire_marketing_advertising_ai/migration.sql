-- "Marketing, advertising and AI" was never approved for the standard expense
-- line item list. Cancel the requests still open on it (BS-27-391) and take it
-- off the list. It's retired rather than deleted because the cancelled
-- requests keep pointing at it.

-- Same history entry a normal Cancel writes (drafts get none, as with Cancel).
INSERT INTO "ReviewDecision" ("id", "budgetRequestId", "stage", "decision", "decidedById", "comment", "timestamp")
SELECT
  'retire_mai_' || br."id",
  br."id",
  br."currentStage",
  'CANCEL',
  COALESCE(
    (SELECT u."id" FROM "User" u WHERE u."name" = 'Princess Vera P. Jumalon' ORDER BY u."createdAt" LIMIT 1),
    (SELECT ra."userId" FROM "RoleAssignment" ra WHERE ra."roleType" = 'BUDGET_OFFICER' ORDER BY ra."createdAt" LIMIT 1),
    br."createdById"
  ),
  'Cancelled by the Budget Officer: "Marketing, advertising and AI" is not in the standard expense line item list and has been removed from it. Please re-file under the correct line item.',
  now()
FROM "BudgetRequest" br
JOIN "ExpenseLineItem" eli ON eli."id" = br."expenseLineItemId"
WHERE lower(trim(eli."name")) = 'marketing, advertising and ai'
  AND br."currentStage" NOT IN ('DRAFT', 'APPROVED', 'REJECTED', 'CANCELLED');

UPDATE "BudgetRequest" br
SET "currentStage" = 'CANCELLED', "status" = 'CANCELLED', "assigneeId" = NULL, "updatedAt" = now()
FROM "ExpenseLineItem" eli
WHERE eli."id" = br."expenseLineItemId"
  AND lower(trim(eli."name")) = 'marketing, advertising and ai'
  AND br."currentStage" NOT IN ('APPROVED', 'REJECTED', 'CANCELLED');

UPDATE "ExpenseLineItem"
SET "status" = 'RETIRED', "updatedAt" = now()
WHERE lower(trim("name")) = 'marketing, advertising and ai';
