"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const clinicSchedule = require("../services/clinicSchedule");

test("weekdays and weekends are open all day by default", () => {
  const monday = clinicSchedule.resolveOperatingHours("2026-09-28", null);
  const saturday = clinicSchedule.resolveOperatingHours("2026-09-26", null);
  const sunday = clinicSchedule.resolveOperatingHours("2026-09-27", null);
  assert.equal(monday.source, "weekday");
  assert.equal(monday.open, "00:00");
  assert.equal(monday.close, "24:00");
  assert.equal(monday.compact, "24h");
  assert.equal(saturday.source, "weekend");
  assert.equal(saturday.open, "00:00");
  assert.equal(saturday.close, "24:00");
  assert.equal(saturday.compact, "24h");
  assert.equal(sunday.open, "00:00");
  assert.equal(sunday.close, "24:00");

  const times = clinicSchedule.generateSlotTimes("00:00", "24:00", 30);
  assert.equal(times[0], "00:00");
  assert.equal(times.at(-1), "23:30");
  assert.equal(times.includes("16:00"), true);
});

test("holiday hours take precedence over weekday hours", () => {
  const hours = clinicSchedule.resolveOperatingHours("2026-09-28", { is_holiday: true, mode: "default" });
  assert.equal(hours.source, "holiday");
  assert.equal(hours.open, "00:00");
  assert.equal(hours.close, "24:00");
  assert.equal(hours.isHoliday, true);
});

test("24:00 is a valid exclusive close instant", () => {
  assert.equal(clinicSchedule.normalizeTime("24:00"), "24:00");
  assert.equal(clinicSchedule.normalizeTime("24:00:00"), "24:00");
  assert.equal(clinicSchedule.toMinutes("24:00"), 24 * 60);
  assert.equal(clinicSchedule.formatClock("24:00"), "12:00 AM");
  assert.equal(clinicSchedule.formatHourRange("00:00", "24:00"), "Open 24 hours");
});

test("explicit custom hours and closures override holidays", () => {
  const custom = clinicSchedule.resolveOperatingHours("2026-09-29", {
    mode: "custom",
    is_holiday: true,
    open_time: "11:00",
    close_time: "16:00",
  });
  const closed = clinicSchedule.resolveOperatingHours("2026-09-29", { mode: "closed", is_holiday: true });
  assert.equal(custom.source, "custom");
  assert.equal(custom.open, "11:00");
  assert.equal(closed.source, "closed");
  assert.equal(closed.closed, true);
});

test("slots are generated inside operating hours and skip booked or unavailable times", () => {
  const hours = clinicSchedule.resolveOperatingHours("2026-09-29", {
    mode: "custom",
    open_time: "11:00",
    close_time: "16:00",
  });
  const times = clinicSchedule.generateSlotTimes(hours.open, hours.close, 30);
  assert.deepEqual(times.slice(0, 2), ["11:00", "11:30"]);
  assert.equal(times.at(-1), "15:30");
  assert.equal(times.includes("16:00"), false);

  const slots = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map([["12:00", "unavailable"]]),
    new Map([["11:00", 1]])
  );
  assert.equal(slots.find((slot) => slot.time === "11:00").bookable, true);
  assert.equal(slots.find((slot) => slot.time === "11:00").bookedCount, 1);
  assert.equal(slots.find((slot) => slot.time === "12:00").status, "unavailable");
  assert.equal(slots.find((slot) => slot.time === "11:30").bookable, true);
  const full = clinicSchedule.buildSlots(
    hours,
    clinicSchedule.DEFAULTS,
    new Map(),
    new Map([["11:00", clinicSchedule.SLOT_CAPACITY]])
  );
  assert.equal(full.find((slot) => slot.time === "11:00").bookable, false);
  assert.equal(full.find((slot) => slot.time === "11:00").status, "booked");
  assert.equal(clinicSchedule.isSlotBookable(hours, clinicSchedule.DEFAULTS, new Map(), new Map(), "16:00"), false);
  assert.equal(
    clinicSchedule.isSlotBookable({ ...hours, closed: true }, clinicSchedule.DEFAULTS, new Map(), new Map(), "11:00"),
    false
  );
});
