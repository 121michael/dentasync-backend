"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const bookingLimits = require("../services/bookingLimits");

function fakeDb({ active = null, cancellationCount = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes("FROM patient_portal_appointments") && String(sql).includes("<> ALL")) {
        return { rows: active ? [active] : [] };
      }
      if (String(sql).includes("COUNT(*)")) {
        return { rows: [{ count: cancellationCount }] };
      }
      return { rows: [] };
    },
  };
}

test("active appointment statuses stay outside the terminal list", () => {
  for (const status of ["pending", "confirmed", "checked_in", "approved"]) {
    assert.equal(bookingLimits.TERMINAL_STATUSES.includes(status), false);
  }
  for (const status of ["completed", "cancelled", "rescheduled", "no_show"]) {
    assert.equal(bookingLimits.TERMINAL_STATUSES.includes(status), true);
  }
});

test("clinic month boundaries use Asia/Manila", () => {
  const beforeMidnight = new Date("2026-01-31T15:59:00.000Z"); // 23:59 Manila
  const afterMidnight = new Date("2026-01-31T16:00:00.000Z"); // 00:00 Feb 1 Manila
  const january = bookingLimits.clinicMonthBounds(beforeMidnight, "Asia/Manila");
  const february = bookingLimits.clinicMonthBounds(afterMidnight, "Asia/Manila");
  assert.equal(january.start.toISOString(), "2025-12-31T16:00:00.000Z");
  assert.equal(january.end.toISOString(), "2026-01-31T16:00:00.000Z");
  assert.equal(february.start.toISOString(), "2026-01-31T16:00:00.000Z");
  assert.equal(february.end.toISOString(), "2026-02-28T16:00:00.000Z");
});

test("first and third cancellations do not block booking; the fourth attempt does", async () => {
  const now = new Date("2026-03-15T04:00:00.000Z");
  const first = fakeDb({ cancellationCount: 1 });
  await bookingLimits.assertCanBook(first, "patient-1", now);

  const thirdCancelStillOpen = fakeDb({ cancellationCount: 2 });
  await bookingLimits.assertCanBook(thirdCancelStillOpen, "patient-1", now);

  const third = fakeDb({ cancellationCount: 3 });
  await assert.rejects(
    () => bookingLimits.assertCanBook(third, "patient-1", now),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(
        error.message,
        "You've cancelled 3 appointments this month. You can book again starting April 1, 2026."
      );
      return true;
    }
  );
});

test("an active appointment message wins over the monthly cancellation limit", async () => {
  const db = fakeDb({
    active: { id: 9, status: "pending" },
    cancellationCount: 3,
  });
  await assert.rejects(
    () => bookingLimits.assertCanBook(db, "patient-1", new Date("2026-03-15T04:00:00.000Z")),
    (error) => {
      assert.equal(error.message, bookingLimits.ACTIVE_BOOKING_MESSAGE);
      return true;
    }
  );
  assert.equal(db.calls.some((call) => call.sql.includes("COUNT(*)")), false);
});

test("month rollover clears the booking block", () => {
  const march = bookingLimits.bookingBlockMessage({
    active: null,
    cancellationCount: 3,
    now: new Date("2026-03-31T15:30:00.000Z"),
  });
  const april = bookingLimits.bookingBlockMessage({
    active: null,
    cancellationCount: 0,
    now: new Date("2026-03-31T16:00:00.000Z"),
  });
  assert.match(march, /April 1, 2026/);
  assert.equal(april, null);
});

test("cancellation count query uses the clinic month window", async () => {
  const db = fakeDb({ cancellationCount: 2 });
  const now = new Date("2026-01-31T15:59:00.000Z");
  const count = await bookingLimits.countPatientCancellations(db, "patient-1", now);
  assert.equal(count, 2);
  const countCall = db.calls.find((call) => call.sql.includes("COUNT(*)"));
  assert.equal(countCall.params[1], "2025-12-31T16:00:00.000Z");
  assert.equal(countCall.params[2], "2026-01-31T16:00:00.000Z");
  assert.match(countCall.sql, /status = 'cancelled'/);
  assert.match(countCall.sql, /cancelled_by_role/);
});
