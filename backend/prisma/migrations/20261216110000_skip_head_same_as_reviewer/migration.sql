-- When a line item's Centralized Dept Requestor/Reviewer and Centralized Dept
-- Head are the same person, Centralized Head Review is now skipped (see
-- approvalChain.ts's sameReviewerAndHead). Requests that person has already
-- approved as Requestor/Reviewer, and that are now only waiting for them again
-- as Head, move on to the next stage. Left where they are: ones waiting on
-- someone else (picked or reassigned), and ones returned to this stage.
UPDATE "BudgetRequest" br
SET "currentStage" = (CASE WHEN br."centralizedHead2Review" THEN 'CENTRALIZED_HEAD_2_REVIEW' ELSE 'BUDGET_OFFICER_VALIDATION' END)::"RequestStage",
    "assigneeId" = NULL,
    "updatedAt" = now()
FROM "ExpenseLineItem" eli
WHERE eli."id" = br."expenseLineItemId"
  AND br."requestCategory" = 'GAE'
  AND br."currentStage" = 'CENTRALIZED_HEAD_REVIEW'
  AND eli."centralizedReviewerId" = eli."centralizedHeadId"
  AND COALESCE(br."assigneeId", eli."centralizedHeadId") = eli."centralizedHeadId"
  AND EXISTS (
    SELECT 1
    FROM (
      SELECT d."stage", d."decision", d."decidedById"
      FROM "ReviewDecision" d
      WHERE d."budgetRequestId" = br."id"
      ORDER BY d."timestamp" DESC
      LIMIT 1
    ) last
    WHERE last."stage" = 'CENTRALIZED_L1_REVIEW'
      AND last."decision" = 'APPROVE'
      AND last."decidedById" = eli."centralizedHeadId"
  );
