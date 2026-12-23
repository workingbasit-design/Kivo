/**
 * Business settings schema (src/lib/business-settings-schema.ts).
 * 2026-12-23 tester Leg A: Settings Phone `abc!!!` saved and persisted
 * (no validation at all), and the WhatsApp regex accepted `123`.
 * Both now go through validatePhone, like the customer phone field.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { businessSettingsSchema } from '../business-settings-schema.ts';

const base = { name: 'QATEST Plumbing' };

test('settings phone: garbage is rejected with a friendly message', () => {
  for (const phone of ['abc!!!', 'xyz-not-a-phone', '123']) {
    const r = businessSettingsSchema.safeParse({ ...base, phone });
    assert.equal(r.success, false, phone);
    if (!r.success) {
      assert.equal(r.error.issues[0]?.message, 'Enter a valid phone number');
    }
  }
});

test('settings phone: empty and valid Canadian numbers pass', () => {
  assert.ok(businessSettingsSchema.safeParse({ ...base, phone: '' }).success);
  assert.ok(businessSettingsSchema.safeParse({ ...base }).success);
  for (const phone of ['4165550100', '+1 416-555-0100', '(416) 555-0100']) {
    assert.ok(
      businessSettingsSchema.safeParse({ ...base, phone }).success,
      phone
    );
  }
});

test('settings WhatsApp: weak-regex leftovers are rejected', () => {
  for (const whatsappNumber of ['123', 'call-me-maybe!!']) {
    const r = businessSettingsSchema.safeParse({ ...base, whatsappNumber });
    assert.equal(r.success, false, whatsappNumber);
    if (!r.success) {
      assert.equal(
        r.error.issues[0]?.message,
        'Enter a valid WhatsApp number'
      );
    }
  }
});

test('settings WhatsApp: empty, Canadian and international + numbers pass', () => {
  assert.ok(
    businessSettingsSchema.safeParse({ ...base, whatsappNumber: '' }).success
  );
  for (const whatsappNumber of ['4165550100', '+14165550100', '+442071234567']) {
    assert.ok(
      businessSettingsSchema.safeParse({ ...base, whatsappNumber }).success,
      whatsappNumber
    );
  }
});
