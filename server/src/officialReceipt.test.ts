/**
 * One payment, one official receipt — whichever screen took it.
 *
 * The series used to be private to ispDesk, so only Operations Desk payments
 * got a number: the same subscriber paying by pay link, PayMongo, the cashier
 * counter or the PPPoE page landed in `transactions` with no OR at all.
 * Whether a payment was receipted depended on which page the staff used,
 * which for a BIR-registered ISP is not a cosmetic difference.
 */
import assert from 'node:assert/strict';

const { db, initSchema, migrate, seed } = await import('./db.js');
initSchema();
migrate();
seed();
const { initExtra } = await import('./extra.js');
const { initIspOps } = await import('./ispOps.js');
const { initIspDesk } = await import('./ispDesk.js');
const { initGenieacs } = await import('./genieacs.js');
initExtra();
initIspOps();
initIspDesk();
initGenieacs();

const { issueOfficialReceipt, peekOfficialReceipt } = await import('./officialReceipt.js');

const settings = () =>
  db.prepare('SELECT bir_or_prefix AS prefix, bir_or_next AS next FROM isp_settings WHERE id = 1').get() as {
    prefix: string;
    next: number;
  };

// ── The series is a series ──────────────────────────────────────────────────
db.prepare("UPDATE isp_settings SET bir_or_prefix = 'OR', bir_or_next = 1 WHERE id = 1").run();

assert.equal(peekOfficialReceipt(), 'OR-000001', 'peek shows the next number');
assert.equal(settings().next, 1, 'and does not consume it');

const first = issueOfficialReceipt();
assert.equal(first?.orNumber, 'OR-000001', 'the first number is taken');
assert.equal(first?.series, 1, 'and reports its position');
assert.equal(settings().next, 2, 'the counter moved on');

const second = issueOfficialReceipt();
assert.equal(second?.orNumber, 'OR-000002', 'the next caller gets the next number');
assert.notEqual(first?.orNumber, second?.orNumber, 'no two payments share a number');

// A hundred in a row are all distinct and contiguous — a gap or a repeat in a
// BIR series is what has to be explained to an examiner.
const run = Array.from({ length: 100 }, () => issueOfficialReceipt()?.orNumber);
assert.equal(new Set(run).size, 100, 'no duplicates across a long run');
assert.equal(run[0], 'OR-000003', 'continues from where it left off');
assert.equal(run[99], 'OR-000102', 'and stays contiguous');

// The prefix is the operator's, sanitised.
db.prepare("UPDATE isp_settings SET bir_or_prefix = 'AB-C/../x', bir_or_next = 7 WHERE id = 1").run();
assert.equal(issueOfficialReceipt()?.orNumber, 'AB-Cx-000007', 'path characters are stripped from the prefix');
db.prepare("UPDATE isp_settings SET bir_or_prefix = '' WHERE id = 1").run();
assert.match(issueOfficialReceipt()!.orNumber, /^OR-/, 'an empty prefix falls back to OR');

// ── A failed write must not burn a number ───────────────────────────────────
// The allocator is called inside the caller's transaction, so a rollback
// takes the counter back with it.
db.prepare("UPDATE isp_settings SET bir_or_prefix = 'OR', bir_or_next = 500 WHERE id = 1").run();
let taken: string | null = null;
try {
  db.transaction(() => {
    taken = issueOfficialReceipt()!.orNumber;
    throw new Error('ledger write failed');
  })();
} catch {
  /* expected */
}
assert.equal(taken, 'OR-000500', 'the number was allocated inside the transaction');
assert.equal(settings().next, 500, 'and handed back when the transaction rolled back');
assert.equal(issueOfficialReceipt()?.orNumber, 'OR-000500', 'so the next real payment gets it instead');

// ── Every money-in channel is receipted ─────────────────────────────────────
const { recordPppoePayment } = await import('./billing.js');
const { recordIspPayment } = await import('./ispDesk.js');

db.prepare("UPDATE isp_settings SET bir_or_prefix = 'OR', bir_or_next = 900 WHERE id = 1").run();
// A plan with a linked PPP profile, as recordPppoePayment requires.
db.prepare(
  `INSERT INTO profiles (name, rate_limit, price, type, ppp_profile)
   VALUES ('TESTPLAN-OR', '10M/10M', 500, 'plan', 'default')`
).run();
const mkUser = (username: string) =>
  Number(
    db
      .prepare(
        `INSERT INTO pppoe_users (username, password, customer_name, profile, status, service, subscription_due, price)
         VALUES (?, 'x', ?, 'TESTPLAN-OR', 'Active', 'pppoe', date('now'), 500)`
      )
      .run(username, username).lastInsertRowid
  );
const orOf = (txId: number) =>
  (db.prepare('SELECT or_number AS o FROM transactions WHERE id = ?').get(txId) as { o: string | null } | undefined)?.o ?? null;

// The PPPoE page / pay link / cashier path, which previously issued none.
const panelUser = mkUser('panelpay');
const panelPaid = await recordPppoePayment(panelUser, { months: 1, source: 'test-panel' });
const panelTx = Number((panelPaid as any).transactionId);
assert.ok(panelTx > 0, 'the payment was recorded');
const panelOr = orOf(panelTx);
assert.ok(panelOr, 'a panel payment now carries an official receipt');
assert.match(panelOr!, /^OR-0009\d\d$/, 'from the same series as the desk');

// It is also in receipt_json under the key the desk has always used, so
// anything already reading that keeps working.
const panelReceipt = JSON.parse(
  String((db.prepare('SELECT receipt_json AS r FROM transactions WHERE id = ?').get(panelTx) as any).r)
);
assert.equal(panelReceipt.or, panelOr, 'and is mirrored into receipt_json');

// The Operations Desk path, which always did.
const deskUser = mkUser('deskpay');
const deskPaid = (await recordIspPayment({ pppoeUserId: deskUser, amount: 500, method: 'cash', cashier: 'maria' })) as any;
assert.match(String(deskPaid.or_number), /^OR-/, 'the desk still issues one');
assert.notEqual(String(deskPaid.or_number), panelOr, 'and never the same number as another channel');

// ── Money that is only moved is not receipted twice ─────────────────────────
const movedUser = mkUser('movedpay');
const beforeMove = settings().next;
const moved = await recordPppoePayment(movedUser, {
  months: 1,
  source: 'test-reassign',
  issueReceipt: false,
  carryOrNumber: panelOr,
});
const movedTx = Number((moved as any).transactionId);
assert.equal(orOf(movedTx), panelOr, 'a reassignment carries the original receipt');
assert.equal(settings().next, beforeMove, 'and takes nothing from the series');

// Belt and braces: issueReceipt false with nothing to carry issues nothing,
// rather than quietly falling back to a fresh number.
const bareUser = mkUser('barepay');
const beforeBare = settings().next;
const bare = await recordPppoePayment(bareUser, { months: 1, source: 'test-bare', issueReceipt: false });
assert.equal(orOf(Number((bare as any).transactionId)), null, 'no receipt when one was not asked for');
assert.equal(settings().next, beforeBare, 'and the series is untouched');

console.log('officialReceipt.test.ts: ok');
