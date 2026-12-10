-- A line item taken off the standard list while requests still reference it
-- (so it can't be deleted). Its own migration: Postgres can't use a new enum
-- value in the same transaction that adds it.
ALTER TYPE "ExpenseLineItemStatus" ADD VALUE 'RETIRED';
