/**
 * Unit tests for quote money math (src/lib/quote-totals.ts): subtotal →
 * discount → tax → total. DB-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeQuoteTotals,
  quoteAddonTaxes,
  quoteBreakdownWithAddons,
  quoteAgreedTotal,
  quoteDisplayTax,
  quoteTaxApplies,
  quoteTotalWithAddons,
} from '../quote-totals.ts';

const noDiscount = { type: null as null, value: null };

test('no discount: subtotal + tax = total', () => {
  const r = computeQuoteTotals(
    [
      { qty: 2, unitPrice: 50 },
      { qty: 1, unitPrice: 99.99 },
    ],
    noDiscount,
    [{ name: 'HST', rate: 13 }]
  );
  assert.equal(r.subtotal, 199.99);
  assert.equal(r.discountAmount, 0);
  assert.equal(r.taxable, 199.99);
  assert.equal(r.taxAmount, 26);
  assert.equal(r.total, 225.99);
});

test('PERCENT discount applies before tax', () => {
  const r = computeQuoteTotals(
    [{ qty: 1, unitPrice: 200 }],
    { type: 'PERCENT', value: 10 },
    [{ name: 'GST', rate: 5 }]
  );
  assert.equal(r.subtotal, 200);
  assert.equal(r.discountAmount, 20);
  assert.equal(r.taxable, 180);
  assert.equal(r.taxAmount, 9);
  assert.equal(r.total, 189);
});

test('AMOUNT discount applies before tax', () => {
  const r = computeQuoteTotals(
    [{ qty: 1, unitPrice: 200 }],
    { type: 'AMOUNT', value: 25 },
    [{ name: 'GST', rate: 5 }]
  );
  assert.equal(r.discountAmount, 25);
  assert.equal(r.taxable, 175);
  assert.equal(r.taxAmount, 8.75);
  assert.equal(r.total, 183.75);
});

test('PERCENT clamps to 0-100', () => {
  const over = computeQuoteTotals([{ qty: 1, unitPrice: 100 }], { type: 'PERCENT', value: 150 }, [{ name: 'GST', rate: 5 }]);
  assert.equal(over.discountAmount, 100);
  assert.equal(over.taxable, 0);
  assert.equal(over.total, 0);

  const under = computeQuoteTotals([{ qty: 1, unitPrice: 100 }], { type: 'PERCENT', value: -20 }, [{ name: 'GST', rate: 5 }]);
  assert.equal(under.discountAmount, 0);
  assert.equal(under.total, 105);
});

test('AMOUNT clamps to 0-subtotal', () => {
  const over = computeQuoteTotals([{ qty: 1, unitPrice: 100 }], { type: 'AMOUNT', value: 999 }, [{ name: 'GST', rate: 5 }]);
  assert.equal(over.discountAmount, 100);
  assert.equal(over.total, 0);

  const under = computeQuoteTotals([{ qty: 1, unitPrice: 100 }], { type: 'AMOUNT', value: -5 }, [{ name: 'GST', rate: 5 }]);
  assert.equal(under.discountAmount, 0);
  assert.equal(under.total, 105);
});

test('null value discount is a no-op', () => {
  const r = computeQuoteTotals([{ qty: 1, unitPrice: 100 }], { type: 'PERCENT', value: null }, [{ name: 'GST', rate: 5 }]);
  assert.equal(r.discountAmount, 0);
  assert.equal(r.total, 105);
});

test('empty items → zero totals', () => {
  const r = computeQuoteTotals([], { type: 'PERCENT', value: 50 }, [{ name: 'HST', rate: 13 }]);
  assert.deepEqual(r, { subtotal: 0, discountAmount: 0, taxable: 0, taxAmount: 0, total: 0 });
});

test('tax applies to the discounted amount, not the raw subtotal', () => {
  const r = computeQuoteTotals(
    [{ qty: 3, unitPrice: 33.33 }],
    { type: 'PERCENT', value: 15 },
    [{ name: 'HST', rate: 13 }]
  );
  // subtotal 99.99, 15% → 15.00 discount, taxable 84.99, tax 11.05
  assert.equal(r.subtotal, 99.99);
  assert.equal(r.discountAmount, 15);
  assert.equal(r.taxable, 84.99);
  assert.equal(r.taxAmount, 11.05);
  assert.equal(r.total, 96.04);
});

test('fractional quantities round to 2dp', () => {
  const r = computeQuoteTotals([{ qty: 1.5, unitPrice: 19.99 }], noDiscount, []);
  assert.equal(r.subtotal, 29.99);
  assert.equal(r.total, 29.99);
});

test('Quebec: per-line tax matches calcTax exactly (preview == stored)', () => {
  // The audit's 1c-divergence case: the server used to store
  // round2(subtotal x totalRate/100) = round2(33.35 x 14.975%) = 4.99 while
  // the preview used per-line rounding = 5.00. Both now go through calcTax.
  // (QST applies to the pre-tax subtotal - the post-2013 Revenu Québec rule.)
  const qcTaxes = [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ];
  const r = computeQuoteTotals([{ qty: 1, unitPrice: 33.35 }], noDiscount, qcTaxes);
  assert.equal(r.taxable, 33.35);
  // GST: 33.35 x 5% = 1.6675 -> 1.67; QST: 33.35 x 9.975% = 3.3266625 -> 3.33
  assert.equal(r.taxAmount, 5.0);
  assert.equal(r.total, 38.35);
});

test('Quebec with discount: tax applies per-line to the discounted amount', () => {
  const qcTaxes = [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ];
  const r = computeQuoteTotals(
    [{ qty: 1, unitPrice: 100 }],
    { type: 'PERCENT', value: 10 },
    qcTaxes
  );
  assert.equal(r.taxable, 90);
  // GST: 90 x 5% = 4.50; QST: 90 x 9.975% = 8.9775 -> 8.98
  assert.equal(r.taxAmount, 13.48);
  assert.equal(r.total, 103.48);
});

test('quoteDisplayTax: unregistered business shows NO tax lines (2026-11-13 deep test)', () => {
  // The $150 ON quote from an unregistered business used to display a
  // fictional "HST 13% $17.26" line backed out of the total from region
  // settings alone; createQuote stores no tax for unregistered businesses
  // (M2), so the display must not invent one.
  const r = quoteDisplayTax(150, [{ name: 'HST', rate: 13 }], false);
  assert.equal(r.rate, 0);
  assert.equal(r.taxAmount, 0);
  assert.equal(r.taxable, 150);
  assert.deepEqual(r.taxLines, []);
});

test('quoteDisplayTax: registered ON business backs out HST exactly', () => {
  // Stored total $169.50 = $150 + 13% HST.
  const r = quoteDisplayTax(169.5, [{ name: 'HST', rate: 13 }], true);
  assert.equal(r.rate, 13);
  assert.equal(r.taxAmount, 19.5);
  assert.equal(r.taxable, 150);
  assert.deepEqual(r.taxLines, [{ name: 'HST', rate: 13, amount: 19.5 }]);
});

test('quoteDisplayTax: registered QC business splits GST + QST, lines sum to tax', () => {
  // Stored total $172.46 = $150 + GST 5% ($7.50) + QST 9.975% ($14.96).
  const qcTaxes = [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ];
  const r = quoteDisplayTax(172.46, qcTaxes, true);
  assert.equal(r.taxAmount, 22.46);
  assert.equal(r.taxable, 150);
  assert.equal(r.taxLines[0].amount, 7.5);
  assert.equal(r.taxLines[1].amount, 14.96);
  assert.equal(
    r.taxLines.reduce((s, l) => s + l.amount, 0),
    r.taxAmount
  );
});

test('quoteDisplayTax: zero total shows no tax even when registered', () => {
  const r = quoteDisplayTax(0, [{ name: 'HST', rate: 13 }], true);
  assert.equal(r.taxAmount, 0);
  assert.equal(r.taxable, 0);
  assert.deepEqual(r.taxLines, [{ name: 'HST', rate: 13, amount: 0 }]);
});

test('quoteTaxApplies: stored tax proves tax-inclusive even after deregistration (2026-12-10 morning QA)', () => {
  // The approved ON quote Q-0002 was built tax-inclusive ($150 + HST 13%
  // = $169.50) while GST was on, then the business toggled GST off and the
  // detail page showed Subtotal $150.00 / Total $169.50 with no tax line.
  // quoteTaxesFromForm stores null for an unregistered business (M2), so a
  // stored selection can only exist when tax was applied at creation.
  assert.equal(quoteTaxApplies(false, 'ON', 13), true);
  assert.equal(quoteTaxApplies(false, 'GST+QST', 14.975), true);
  assert.equal(quoteTaxApplies(true, 'ON', 13), true);
});

test('quoteTaxApplies: no stored tax falls back to current registration (M2 guard preserved)', () => {
  // Legacy quote, no stored selection: an unregistered business must still
  // show no tax lines (2026-11-13 phantom-line deep test).
  assert.equal(quoteTaxApplies(false, null, null), false);
  assert.equal(quoteTaxApplies(true, null, null), true);
});

test('quoteTaxApplies: stored NONE / 0% rate means no tax was charged', () => {
  assert.equal(quoteTaxApplies(false, 'NONE', 0), false);
  assert.equal(quoteTaxApplies(false, 'HST', 0), false);
});

test('quoteDisplayTax + quoteTaxApplies: deregistered business still shows the stored HST line', () => {
  // End-to-end of the bug scenario through the two functions the pages use:
  // $169.50 total, stored ON 13%, business now unregistered.
  const applies = quoteTaxApplies(false, 'ON', 13);
  const r = quoteDisplayTax(169.5, [{ name: 'HST', rate: 13 }], applies);
  assert.equal(r.taxAmount, 19.5);
  assert.equal(r.taxable, 150);
  assert.deepEqual(r.taxLines, [{ name: 'HST', rate: 13, amount: 19.5 }]);
});

test('quoteDisplayTax + quoteTaxApplies: unregistered business with no stored tax still shows no lines', () => {
  const applies = quoteTaxApplies(false, null, null);
  const r = quoteDisplayTax(150, [{ name: 'HST', rate: 13 }], applies);
  assert.deepEqual(r.taxLines, []);
  assert.equal(r.taxable, 150);
});

/* ---- add-on tax (2026-12-16 end-user deep test, Leg B) ----
 * Add-on prices are pre-tax: the converted job price is the
 * post-discount pre-tax base + selected add-ons and invoicing taxes
 * the whole job price. The client-approved total must therefore
 * include tax on the add-ons, or it understates what will be billed. */

test('quoteTotalWithAddons: ON HST on base+add-on (Leg B case)', () => {
  // Pre-tax base $100 + $20 add-on = $120, HST 13% = $15.60.
  // Shown/agreed must be $135.60 (what invoicing the $120 job price
  // bills), not $133.00.
  const taxes = quoteAddonTaxes(true, 'HST', 13, [{ name: 'HST', rate: 13 }]);
  assert.deepEqual(taxes, [{ name: 'HST', rate: 13 }]);
  assert.equal(
    quoteTotalWithAddons(100, [{ price: 20, selected: true }], taxes),
    135.6
  );
});

test('quoteTotalWithAddons: QC GST + QST on base+add-on, QST excluding GST', () => {
  // Pre-tax base $200 + $20 add-on = $220; GST $11.00 + QST $21.95
  // (9.975% of $220, GST excluded) = $252.95, matching an invoice on
  // the $220 converted job price.
  const taxes = quoteAddonTaxes(true, 'GST+QST', 14.975, [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ]);
  assert.deepEqual(taxes, [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ]);
  assert.equal(
    quoteTotalWithAddons(200, [{ price: 20, selected: true }], taxes),
    252.95
  );
});

test('quoteTotalWithAddons: QC $100 + $20 add-on is $137.97, not $137.98 (D3)', () => {
  // 2026-12-17 tester: taxing the add-on separately (base tax $14.98 +
  // add-on GST $1.00/QST $2.00) showed $137.98 on the public page
  // while the invoice on $120 was $137.97 (GST $6.00 + QST $11.97).
  const taxes = quoteAddonTaxes(true, 'GST+QST', 14.975, [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ]);
  assert.equal(
    quoteTotalWithAddons(100, [{ price: 20, selected: true }], taxes),
    137.97
  );
  // Backed-out taxable from the stored $114.98 base total is $100.00.
  assert.equal(quoteDisplayTax(114.98, taxes, true).taxable, 100);
});

test('quoteTotalWithAddons: no-tax quote adds the add-on untaxed', () => {
  // Stored no-tax selection (GST 0%) and unregistered legacy quotes
  // both charge no tax on add-ons.
  assert.deepEqual(quoteAddonTaxes(true, 'GST', 0, [{ name: 'HST', rate: 13 }]), []);
  assert.deepEqual(quoteAddonTaxes(false, null, null, [{ name: 'HST', rate: 13 }]), []);
  assert.equal(quoteTotalWithAddons(100, [{ price: 20, selected: true }], []), 120);
});

test('quoteTotalWithAddons: unselected add-ons never affect the total', () => {
  assert.equal(
    quoteTotalWithAddons(
      100,
      [
        { price: 20, selected: false },
        { price: 10, selected: true },
      ],
      [{ name: 'HST', rate: 13 }]
    ),
    124.3
  );
  assert.equal(quoteTotalWithAddons(100, [], [{ name: 'HST', rate: 13 }]), 113);
});

test('quoteTotalWithAddons: quote discount does not apply to add-ons', () => {
  // $200 items, 10% discount: taxable $180, HST total $203.40.
  // Converted job price is $180 + $20 add-on = $200, invoiced at
  // $226.00 with HST — the agreed total must match that.
  const base = computeQuoteTotals(
    [{ qty: 1, unitPrice: 200 }],
    { type: 'PERCENT', value: 10 },
    [{ name: 'HST', rate: 13 }]
  );
  assert.equal(base.total, 203.4);
  assert.equal(
    quoteTotalWithAddons(base.taxable, [{ price: 20, selected: true }], [
      { name: 'HST', rate: 13 },
    ]),
    226
  );
});

test('quoteAddonTaxes: stored tax survives deregistration; legacy registered uses region', () => {
  // Tax-inclusive quote, business since deregistered: add-ons keep
  // the stored treatment (same rule as quoteTaxApplies).
  assert.deepEqual(quoteAddonTaxes(false, 'HST', 13, []), [
    { name: 'HST', rate: 13 },
  ]);
  // Legacy quote (no stored selection), registered: region taxes.
  assert.deepEqual(quoteAddonTaxes(true, null, null, [{ name: 'HST', rate: 13 }]), [
    { name: 'HST', rate: 13 },
  ]);
});

/* ---- quoteAgreedTotal (2026-12-22 leg B) ----
 * The public sign page and owner print page showed the stored base
 * total alone, ignoring selected add-ons: approved $135.60, /sign
 * showed $113. The agreed total must match the public quote page. */

test('quoteAgreedTotal: ON stored $113 + $20 selected add-on = $135.60', () => {
  assert.equal(
    quoteAgreedTotal(113, 'HST', 13, true, [{ name: 'HST', rate: 13 }], [
      { price: 20, selected: true },
    ]),
    135.6
  );
});

test('quoteAgreedTotal: QC stored $114.98 + $20 selected add-on = $137.97', () => {
  // GST 5% + QST 9.975% (QST excluding GST) on $100 base + $20 add-on.
  assert.equal(
    quoteAgreedTotal(
      114.98,
      'GST+QST',
      14.975,
      true,
      [
        { name: 'GST', rate: 5 },
        { name: 'QST', rate: 9.975 },
      ],
      [{ price: 20, selected: true }]
    ),
    137.97
  );
});

test('quoteAgreedTotal: no add-ons (or none selected) = stored base exactly', () => {
  assert.equal(
    quoteAgreedTotal(113, 'HST', 13, true, [{ name: 'HST', rate: 13 }], []),
    113
  );
  assert.equal(
    quoteAgreedTotal(114.98, 'GST+QST', 14.975, true, [], [
      { price: 20, selected: false },
    ]),
    114.98
  );
});

/* ---- quoteBreakdownWithAddons (2026-12-23 tester Leg B) ----
 * The pro/public breakdown printed base-only lines (Subtotal $100 /
 * HST $13 / Total $113) then "Your total $135.60" — the printed lines
 * did not sum. The breakdown recomputes tax on base + selected
 * add-ons so subtotal + add-ons + tax lines = total exactly. */

test('quoteBreakdownWithAddons: ON $100 + $20 add-on, HST $15.60, total $135.60', () => {
  const r = quoteBreakdownWithAddons(
    100,
    [{ price: 20, selected: true }],
    [{ name: 'HST', rate: 13 }]
  );
  assert.equal(r.addonsTotal, 20);
  assert.equal(r.taxable, 120);
  assert.deepEqual(r.taxLines, [{ name: 'HST', rate: 13, amount: 15.6 }]);
  assert.equal(r.taxAmount, 15.6);
  assert.equal(r.total, 135.6);
  // Printed lines sum: subtotal + add-ons + tax = total.
  assert.equal(100 + r.addonsTotal + r.taxAmount, r.total);
});

test('quoteBreakdownWithAddons: QC GST + QST on base+add-on, QST excluding GST', () => {
  // $100 + $20 = $120; GST 5% $6.00 + QST 9.975% of $120 (GST
  // excluded) $11.97 = $137.97, matching an invoice on $120.
  const r = quoteBreakdownWithAddons(
    100,
    [{ price: 20, selected: true }],
    [
      { name: 'GST', rate: 5 },
      { name: 'QST', rate: 9.975 },
    ]
  );
  assert.equal(r.addonsTotal, 20);
  assert.deepEqual(r.taxLines, [
    { name: 'GST', rate: 5, amount: 6 },
    { name: 'QST', rate: 9.975, amount: 11.97 },
  ]);
  assert.equal(r.taxAmount, 17.97);
  assert.equal(r.total, 137.97);
});

test('quoteBreakdownWithAddons: no add-ons = base breakdown', () => {
  const r = quoteBreakdownWithAddons(100, [], [{ name: 'HST', rate: 13 }]);
  assert.equal(r.addonsTotal, 0);
  assert.equal(r.taxable, 100);
  assert.deepEqual(r.taxLines, [{ name: 'HST', rate: 13, amount: 13 }]);
  assert.equal(r.total, 113);
});

test('quoteBreakdownWithAddons: unselected add-ons are ignored', () => {
  const r = quoteBreakdownWithAddons(
    100,
    [
      { price: 20, selected: false },
      { price: 10, selected: true },
    ],
    [{ name: 'HST', rate: 13 }]
  );
  assert.equal(r.addonsTotal, 10);
  assert.equal(r.taxable, 110);
  assert.equal(r.taxAmount, 14.3);
  assert.equal(r.total, 124.3);
});

test('quoteBreakdownWithAddons: no-tax quote has no tax lines', () => {
  const r = quoteBreakdownWithAddons(100, [{ price: 20, selected: true }], []);
  assert.equal(r.addonsTotal, 20);
  assert.deepEqual(r.taxLines, []);
  assert.equal(r.taxAmount, 0);
  assert.equal(r.total, 120);
});

test('quoteBreakdownWithAddons: total always equals quoteTotalWithAddons', () => {
  const addons = [
    { price: 33.33, selected: true },
    { price: 9.99, selected: false },
  ];
  const taxes = [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ];
  assert.equal(
    quoteBreakdownWithAddons(87.65, addons, taxes).total,
    quoteTotalWithAddons(87.65, addons, taxes)
  );
});
