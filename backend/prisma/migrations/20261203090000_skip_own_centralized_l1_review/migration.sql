-- A GAE request whose requestor is its line item's own Centralized Dept
-- Requestor/Reviewer ("Budgeting System_Expense Line Items" column J) now
-- skips Centralized L1 Review and goes straight to the Centralized
-- Department Head (approvalChain.ts's chainFor / isOwnL1Reviewer).
--
-- Requests already waiting at that stage on their own requestor move on to
-- Centralized Department Head Review the same way an approval there would:
-- assigned to the picked Centralized Department Head when one was set, else
-- left to the owning department's Centralized Department Head role. One that
-- was reassigned to someone else at that stage is left where it is (it still
-- moves on normally when that person approves it).
INSERT INTO "ReviewDecision" ("id", "budgetRequestId", "stage", "decision", "decidedById", "comment", "timestamp")
SELECT
  'skipl1_' || br."id",
  br."id",
  'CENTRALIZED_L1_REVIEW',
  'APPROVE',
  br."createdById",
  'Skipped automatically: the requestor is this line item''s own Centralized Dept Requestor/Reviewer.',
  now()
FROM "BudgetRequest" br
JOIN "ExpenseLineItem" eli ON eli."id" = br."expenseLineItemId"
WHERE br."currentStage" = 'CENTRALIZED_L1_REVIEW'
  AND eli."centralizedReviewerId" = br."createdById"
  AND (br."assigneeId" IS NULL OR br."assigneeId" = br."createdById");

UPDATE "BudgetRequest" br
SET "currentStage" = 'CENTRALIZED_HEAD_REVIEW',
    "assigneeId" = br."centralizedHeadId",
    "updatedAt" = now()
FROM "ExpenseLineItem" eli
WHERE eli."id" = br."expenseLineItemId"
  AND br."currentStage" = 'CENTRALIZED_L1_REVIEW'
  AND eli."centralizedReviewerId" = br."createdById"
  AND (br."assigneeId" IS NULL OR br."assigneeId" = br."createdById");
