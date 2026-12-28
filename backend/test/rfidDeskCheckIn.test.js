"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const staffCheckIn = require("../services/staffCheckIn");
const rfidDeskCheckIn = require("../services/rfidDeskCheckIn");

test("normalizeRfidTag strips colons and uppercases hex UIDs", () => {
  assert.equal(staffCheckIn.normalizeRfidTag("aa:bb:cc:dd"), "AABBCCDD");
  assert.equal(staffCheckIn.normalizeRfidTag("  DE AD BE EF  "), "DEADBEEF");
});

test("device key compare is secret-based", () => {
  const env = { RFID_DEVICE_SECRET: "clinic-reader-secret" };
  assert.equal(rfidDeskCheckIn.deviceSecretConfigured(env), true);
  assert.equal(rfidDeskCheckIn.deviceKeyMatches("clinic-reader-secret", env), true);
  assert.equal(rfidDeskCheckIn.deviceKeyMatches("wrong", env), false);
  assert.equal(rfidDeskCheckIn.deviceKeyMatches("", env), false);
});

test("RFID authentication fails closed when the device secret is missing or blank", () => {
  for (const env of [{}, { RFID_DEVICE_SECRET: "" }, { RFID_DEVICE_SECRET: "   " }]) {
    assert.equal(rfidDeskCheckIn.deviceSecretConfigured(env), false);
    assert.equal(rfidDeskCheckIn.resolvedDeviceSecret(env), "");
    assert.equal(rfidDeskCheckIn.deviceKeyMatches("clinic-reader-secret", env), false);
    const denied = rfidDeskCheckIn.authorizePublicRfidRequest(
      {
        get() {
          return "clinic-reader-secret";
        },
        body: {},
      },
      env
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 503);
  }
});

test("public RFID routes fail closed, then accept a matching handshake and a registered card", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const express = require("express");
  const { registerPublicRfidRoutes } = require("../routes/publicRfid");
  const sketch = fs.readFileSync(
    path.join(__dirname, "../../firmware/esp32-rfid-checkin/esp32-rfid-checkin.ino"),
    "utf8"
  );
  assert.match(sketch, /#define DEVICE_KEY/);
  assert.match(sketch, /X-RFID-Device-Key/);
  assert.match(sketch, /\/api\/public\/rfid-check-in/);
  assert.match(sketch, /http\.GET\(\)/);
  assert.match(sketch, /http\.POST\(body\)/);

  const previous = process.env.RFID_DEVICE_SECRET;
  const secret = "isolated-test-reader";
  const tag = "A1B2C3D4";

  function fakeDb() {
    const client = {
      async query(sql, params = []) {
        const text = String(sql);
        if (
          /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/i.test(text.trim())
        ) {
          return { rows: [] };
        }
        if (text.includes("pg_advisory_xact_lock")) return { rows: [] };
        if (text.includes("clinic_rfid_readers")) {
          return {
            rows: [
              {
                id: 1,
                branch_id: 1,
                label: "Mandaluyong ESP32",
                name: "Mandaluyong",
                status: "active",
                rfid_enabled: true,
              },
            ],
          };
        }
        if (text.includes("FROM clinic_branches")) {
          return {
            rows: [
              {
                id: 1,
                name: "Mandaluyong",
                status: "active",
                is_main: true,
                rfid_enabled: true,
                qr_enabled: true,
              },
            ],
          };
        }
        if (text.includes("is_today")) {
          return { rows: [{ is_today: true }] };
        }
        if (text.includes("FROM users") && text.includes("rfid_tag")) {
          if (!String(params[0] || "").toUpperCase().includes(tag)) return { rows: [] };
          return {
            rows: [
              {
                id: 42,
                first_name: "Ada",
                last_name: "Lovelace",
                email: "ada@example.test",
                phone: "09170000000",
                role: "patient",
                status: "active",
                is_verified: true,
                rfid_tag: tag,
              },
            ],
          };
        }
        if (text.includes("patient_portal_appointments") && text.includes("appointment.user_id")) {
          return {
            rows: [
              {
                id: 7,
                user_id: 42,
                service_name: "Cleaning",
                dentist_id: "dr-sarah-cruz",
                dentist_name: "Dr. Sarah Cruz",
                appointment_date: "2026-11-05",
                appointment_time: "09:00:00",
                status: "confirmed",
                branch_id: 1,
                patient_name: "Ada Lovelace",
                patient_phone: "09170000000",
                patient_email: "ada@example.test",
              },
            ],
          };
        }
        if (text.includes("patient_portal_queue_entries") && text.includes("queue.user_id")) {
          return {
            rows: [
              {
                id: 9,
                token: "A-001",
                position: 1,
                status: "waiting",
                estimated_wait_minutes: 0,
                checked_in_at: "2026-11-05T01:00:00.000Z",
                appointment_id: 7,
                user_id: "42",
                check_in_method: "rfid",
              },
            ],
          };
        }
        throw new Error(`Unexpected RFID query: ${text.slice(0, 180)}`);
      },
      release() {},
    };
    return {
      async connect() {
        return client;
      },
    };
  }

  const app = express();
  app.use(express.json());
  registerPublicRfidRoutes(app, {
    db: fakeDb(),
    notifyActiveStaff() {},
    notifyDentists() {},
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });

  async function call({ method, headers, body }) {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/public/rfid-check-in`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: response.status, json };
  }

  try {
    delete process.env.RFID_DEVICE_SECRET;
    const missingSecret = await call({
      method: "GET",
      headers: { "X-RFID-Device-Key": secret },
    });
    assert.equal(missingSecret.status, 503);
    assert.match(missingSecret.json.message, /Set RFID_DEVICE_SECRET/);

    process.env.RFID_DEVICE_SECRET = secret;
    const missingKey = await call({ method: "GET" });
    assert.equal(missingKey.status, 403);
    const wrongKey = await call({
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RFID-Device-Key": "wrong-key" },
      body: { rfidTag: tag },
    });
    assert.equal(wrongKey.status, 403);

    const handshake = await call({
      method: "GET",
      headers: { "X-RFID-Device-Key": secret },
    });
    assert.equal(handshake.status, 200);
    assert.equal(handshake.json.ok, true);
    assert.equal(handshake.json.connected, true);

    const checkedIn = await call({
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RFID-Device-Key": secret },
      body: { rfidTag: "a1:b2:c3:d4" },
    });
    assert.equal(checkedIn.status, 200);
    assert.equal(checkedIn.json.method, "rfid");
    assert.equal(checkedIn.json.patient.fullName, "Ada Lovelace");
    assert.equal(checkedIn.json.queue.token, "A-001");

    const unknown = await call({
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RFID-Device-Key": secret },
      body: { rfidTag: "DEADBEEF" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.errorCode, "RFID_UNASSIGNED");
    assert.equal(
      unknown.json.message,
      "RFID card is not assigned to a patient. Please ask an administrator to register this card."
    );
  } finally {
    server.close();
    if (previous === undefined) delete process.env.RFID_DEVICE_SECRET;
    else process.env.RFID_DEVICE_SECRET = previous;
  }
});

test("RFID check-in stays open through 12:29 AM and rejects 12:30 AM until 9:00 AM", async () => {
  const tag = "A1B2C3D4";
  const lateEvening = new Date("2026-12-28T15:59:00.000Z");
  const justAfterMidnight = new Date("2026-12-28T16:00:00.000Z");
  const beforeGraceEnds = new Date("2026-12-28T16:29:00.000Z");
  const atCutoff = new Date("2026-12-28T16:30:00.000Z");
  const beforeOpen = new Date("2026-12-28T00:59:00.000Z");
  const atOpen = new Date("2026-12-28T01:00:00.000Z");
  assert.equal(rfidDeskCheckIn.clinicClockHm(lateEvening), "23:59");
  assert.equal(rfidDeskCheckIn.clinicClockHm(justAfterMidnight), "00:00");
  assert.equal(rfidDeskCheckIn.clinicClockHm(beforeGraceEnds), "00:29");
  assert.equal(rfidDeskCheckIn.clinicClockHm(atCutoff), "00:30");
  assert.equal(rfidDeskCheckIn.clinicClockHm(beforeOpen), "08:59");
  assert.equal(rfidDeskCheckIn.clinicClockHm(atOpen), "09:00");
  assert.equal(rfidDeskCheckIn.RFID_AFTER_MIDNIGHT_CLOSE, "00:30");
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(lateEvening), true);
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(justAfterMidnight), true);
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(beforeGraceEnds), true);
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(atCutoff), false);
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(beforeOpen), false);
  assert.equal(rfidDeskCheckIn.rfidCheckInAcceptsAt(atOpen), true);
  assert.equal(rfidDeskCheckIn.rfidAcceptanceClose(lateEvening), "24:00");
  assert.equal(rfidDeskCheckIn.rfidAcceptanceClose(beforeGraceEnds), "00:30");
  assert.equal(require("../services/clinicSchedule").DEFAULTS.weekdayClose, "16:00");

  const closedDay = rfidDeskCheckIn.rfidWalkInHours({ closed: true, close: null });
  assert.equal(closedDay.closed, true);
  const extended = rfidDeskCheckIn.rfidWalkInHours({ closed: false, open: "09:00", close: "16:00" }, "24:00");
  assert.equal(extended.open, "09:00");
  assert.equal(extended.close, "24:00");
  const grace = rfidDeskCheckIn.rfidWalkInHours({ closed: false, open: "09:00", close: "16:00" }, "00:30");
  assert.equal(grace.open, "00:00");
  assert.equal(grace.close, "00:30");

  let connects = 0;
  const db = {
    async connect() {
      connects += 1;
      throw new Error("database should not be used after the RFID cutoff");
    },
  };
  const atResult = await rfidDeskCheckIn.checkInByRfidTag(db, { rfidTag: tag, now: atCutoff });
  const earlyResult = await rfidDeskCheckIn.checkInByRfidTag(db, { rfidTag: "aa:bb:cc:dd", now: beforeOpen });
  assert.equal(connects, 0);
  assert.equal(atResult.ok, false);
  assert.equal(atResult.status, 409);
  assert.equal(atResult.errorCode, "RFID_CHECK_IN_CLOSED");
  assert.match(atResult.message, /12:30 AM/);
  assert.equal(earlyResult.errorCode, "RFID_CHECK_IN_CLOSED");

  const client = {
    async query(sql) {
      const text = String(sql);
      if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/i.test(text.trim())) {
        return { rows: [] };
      }
      if (text.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (text.includes("clinic_rfid_readers")) {
        return { rows: [{ id: 1, branch_id: 1, label: "Desk", name: "Mandaluyong", status: "active", rfid_enabled: true }] };
      }
      if (text.includes("FROM clinic_branches")) {
        return { rows: [{ id: 1, name: "Mandaluyong", status: "active", is_main: true, rfid_enabled: true, qr_enabled: true }] };
      }
      if (text.includes("is_today")) return { rows: [{ is_today: true }] };
      if (text.includes("FROM users") && text.includes("rfid_tag")) {
        return {
          rows: [{
            id: 42,
            first_name: "Ada",
            last_name: "Lovelace",
            email: "ada@example.test",
            phone: "09170000000",
            role: "patient",
            status: "active",
            is_verified: true,
            rfid_tag: tag,
          }],
        };
      }
      if (text.includes("patient_portal_appointments") && text.includes("appointment.user_id")) {
        return {
          rows: [{
            id: 7,
            user_id: 42,
            service_name: "Cleaning",
            dentist_id: "dr-sarah-cruz",
            dentist_name: "Dr. Sarah Cruz",
            appointment_date: "2026-12-29",
            appointment_time: "00:00:00",
            status: "confirmed",
            branch_id: 1,
            patient_name: "Ada Lovelace",
          }],
        };
      }
      if (text.includes("patient_portal_queue_entries") && text.includes("queue.user_id")) {
        return {
          rows: [{
            id: 9,
            token: "A-001",
            position: 1,
            status: "waiting",
            estimated_wait_minutes: 0,
            checked_in_at: "2026-12-28T16:29:00.000Z",
            appointment_id: 7,
            user_id: "42",
            check_in_method: "rfid",
          }],
        };
      }
      throw new Error(`Unexpected RFID query: ${text.slice(0, 180)}`);
    },
    release() {},
  };
  const accepted = await rfidDeskCheckIn.checkInByRfidTag(
    { async connect() { return client; } },
    { rfidTag: "a1:b2:c3:d4", now: beforeGraceEnds }
  );
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.payload.method, "rfid");
  assert.equal(accepted.payload.patient.fullName, "Ada Lovelace");
});

test("a configured test device is authorized and invalid keys are denied", () => {
  const env = { RFID_DEVICE_SECRET: "isolated-test-reader" };
  const req = {
    get(name) {
      return name.toLowerCase() === "x-rfid-device-key" ? "isolated-test-reader" : "";
    },
    body: {},
  };
  const allowed = rfidDeskCheckIn.authorizePublicRfidRequest(req, env);
  assert.equal(allowed.ok, true);
  const invalid = rfidDeskCheckIn.authorizePublicRfidRequest(
    {
      get() {
        return "wrong-key";
      },
      body: {},
    },
    env
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 403);
});
