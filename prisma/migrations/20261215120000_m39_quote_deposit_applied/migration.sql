-- m39: quote-deposit application tracking (2026-12-15 deep test, F-1).
--
-- A collected quote deposit was never applied to the invoice billed for
-- the converted job: the customer was billed the full amount again and
-- the deposit was orphaned in Money/Reports. Applying a deposit creates
-- a Payment row on the invoice; these columns track how much of each
-- deposit has been applied (cumulative, remainder carries forward).
--
-- Safe: three nullable columns, no existing rows touched. Idempotent:
-- ADD COLUMN IF NOT EXISTS, so production (db push in the Vercel
-- build) and CI (migrate deploy) converge either way.
ALTER TABLE "QuoteDeposit" ADD COLUMN IF NOT EXISTS "appliedAmountCents" BIGINT;
ALTER TABLE "QuoteDeposit" ADD COLUMN IF NOT EXISTS "appliedInvoiceId" TEXT;
ALTER TABLE "QuoteDeposit" ADD COLUMN IF NOT EXISTS "appliedAt" TIMESTAMP(3);
