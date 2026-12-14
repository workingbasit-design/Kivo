-- m38: invoice discount columns (2026-12-14 deep test, tester leg A).
--
-- The invoice form rendered the shared LineItemsEditor discount
-- controls, but createInvoice never read them: a $200 invoice with a
-- 10% discount previewed "Discount -$20.00" yet totalled $226.00
-- (HST on the undiscounted amount). These columns mirror Quote's
-- discount fields; subtotalCents stores the NET discounted pre-tax
-- amount and discountAmountCents preserves the discount taken.
--
-- Safe: four nullable columns, no existing rows touched. Idempotent:
-- ADD COLUMN IF NOT EXISTS, so production (db push in the Vercel
-- build) and CI (migrate deploy) converge either way.
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountType" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountValue" DOUBLE PRECISION;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountValueCents" BIGINT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountAmountCents" BIGINT;
