/**
 * The BIR official-receipt series.
 *
 * One allocator, because there is one series. It used to be private to
 * ispDesk, so only payments taken at the Operations Desk got a receipt
 * number: the same subscriber paying through a pay link, PayMongo, the
 * cashier counter or the PPPoE page was written to `transactions` with no OR
 * at all. Whether a payment got an official receipt depended on which screen
 * the staff happened to use, which for a BIR-registered ISP is not a
 * cosmetic difference.
 *
 * It lives in its own module rather than in billing or ispDesk because
 * ispDesk already imports billing; billing importing ispDesk back would be a
 * cycle. This file depends on nothing but the database.
 *
 * The series is panel-managed — `bir_or_prefix` is editable from the
 * Operations Desk policy tab and `bir_or_next` is the panel's counter — so
 * the panel, not a paper book, is already the system of record for it.
 */
import { db } from './db.js';

export type ReceiptIssue = { orNumber: string; series: number };

/**
 * Take the next number in the series.
 *
 * MUST be called inside the same db.transaction() as the ledger row it
 * belongs to. The counter is bumped as it is read, so a caller that allocates
 * and then fails would otherwise burn a receipt number on a payment that was
 * never recorded — and a gap in a BIR series is the kind of thing that has to
 * be explained to an examiner.
 *
 * Returns null only when the settings table is not there at all, which in a
 * booted panel cannot happen (initIspDesk runs before any route is served)
 * but does in a unit test that pulls in billing on its own. Callers record
 * the payment either way: a missing receipt number must never cost a
 * subscriber their payment.
 */
export function issueOfficialReceipt(): ReceiptIssue | null {
  try {
    const row = db.prepare('SELECT bir_or_prefix AS prefix, bir_or_next AS next FROM isp_settings WHERE id = 1').get() as
      | { prefix: string | null; next: number | null }
      | undefined;
    if (!row) return null;
    const series = Number(row.next) || 1;
    const prefix = String(row.prefix || 'OR').replace(/[^A-Za-z0-9-]/g, '') || 'OR';
    db.prepare('UPDATE isp_settings SET bir_or_next = ? WHERE id = 1').run(series + 1);
    return { orNumber: `${prefix}-${String(series).padStart(6, '0')}`, series };
  } catch {
    // No isp_settings table yet. Not a reason to refuse the payment.
    return null;
  }
}

/** The number the next receipt would take, without consuming it. */
export function peekOfficialReceipt(): string | null {
  try {
    const row = db.prepare('SELECT bir_or_prefix AS prefix, bir_or_next AS next FROM isp_settings WHERE id = 1').get() as
      | { prefix: string | null; next: number | null }
      | undefined;
    if (!row) return null;
    const prefix = String(row.prefix || 'OR').replace(/[^A-Za-z0-9-]/g, '') || 'OR';
    return `${prefix}-${String(Number(row.next) || 1).padStart(6, '0')}`;
  } catch {
    return null;
  }
}
