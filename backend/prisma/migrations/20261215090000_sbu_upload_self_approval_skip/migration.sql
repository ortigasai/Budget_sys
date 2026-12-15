-- SBU Budget Upload Template: which SBU Finance stages the requestor skips
-- (they are that SBU's Finance Officer / Finance Head). Set at submission.
ALTER TABLE "BudgetRequest" ADD COLUMN "skipSfValidation" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BudgetRequest" ADD COLUMN "skipSfHeadReview" BOOLEAN NOT NULL DEFAULT false;
