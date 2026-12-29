"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const dotenv = require("dotenv");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const clinicSchedule = require("../services/clinicSchedule");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const dbName = `ds_slot_cap_${process.pid}_${Date.now().toString(36)}`;
const adminPool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST || "localhost",
  database: "postgres",
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT || 5432),
});
process.env.DB_NAME = dbName;

test("one scheduled patient leaves a walk-in seat in the same slot", () => {
  const hours = { closed: false, open: "13:00", close: "15:00" };
  const defaults = { slotMinutes: 30 };
  const booked = new Map([["13:30", 1]]);
  const slots = clinicSchedule.buildSlots(hours, defaults, new Map(), booked, 0);
  assert.equal(slots.find((slot) => slot.time === "13:30").bookable, true);
  assert.equal(
    clinicSchedule.nearestLaterBookableSlot(hours, defaults, new Map(), booked, 0, "13:30"),
    "13:30"
  );
});

test("a full slot routes a walk-in to the next in-hours time", () => {
  const hours = { closed: false, open: "13:00", close: "15:00" };
  const defaults = { slotMinutes: 30 };
  const booked = new Map([["13:30", 2]]);
  assert.equal(
    clinicSchedule.nearestLaterBookableSlot(hours, defaults, new Map(), booked, 0, "13:30"),
    "14:00"
  );
});

test("a full last slot does not invent an out-of-hours time", () => {
  const hours = { closed: false, open: "13:00", close: "14:00" };
  const defaults = { slotMinutes: 30 };
  const booked = new Map([["13:00", 2], ["13:30", 2]]);
  assert.equal(
    clinicSchedule.nearestLaterBookableSlot(hours, defaults, new Map(), booked, 0, "13:30"),
    null
  );
});

test("walk-in slot capacity, FIFO, and duplicate scans", async (t) => {
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const db = require("../db");
  db.on("error", () => {});
  const { resolveAppSecrets } = require("../lib/securityConfig");
  const { applyClinicBranchSchema } = require("../services/clinicBranches");
  const { applyBranchOperationSchema } = require("../services/branchAccess");
  const patientBranchBooking = require("../services/patientBranchBooking");
  const branchCheckIn = require("../services/branchCheckIn");
  const staffCheckIn = require("../services/staffCheckIn");
  const { createStaffPortalRouter } = require("../routes/staffPortal");
  const { createDentistPortalRouter } = require("../routes/dentistPortal");
  const { authenticateToken } = require("../middleware/authMiddleware");

  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await adminPool.end();
  });

  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "000_create_users.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "002_create_patient_portal.sql"), "utf8"));
  await db.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS rfid_tag TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS patient_category TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS patient_id TEXT;
    ALTER TABLE patient_portal_queue_entries ADD COLUMN IF NOT EXISTS check_in_method TEXT;
    CREATE TABLE IF NOT EXISTS clinic_daily_queue_counters (
      clinic_date DATE NOT NULL,
      prefix TEXT NOT NULL,
      last_sequence INTEGER NOT NULL,
      PRIMARY KEY (clinic_date, prefix)
    );
    CREATE TABLE IF NOT EXISTS admin_portal_settings (setting_key TEXT PRIMARY KEY, setting_value JSONB);
    CREATE TABLE IF NOT EXISTS clinic_patient_treatments (id BIGSERIAL PRIMARY KEY, clinical_record_id BIGINT, treatment TEXT);
    CREATE TABLE IF NOT EXISTS admin_portal_dentist_profiles (
      user_id TEXT PRIMARY KEY,
      specialization TEXT,
      schedule_notes TEXT,
      catalog_dentist_id TEXT
    );
  `);
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "016_staff_walkin_qr.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "026_queue_wait_estimates.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "031_clinic_schedule.sql"), "utf8"));
  await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", "042_appointment_lifecycle.sql"), "utf8"));
  await applyClinicBranchSchema(db);
  await applyBranchOperationSchema(db);
  await patientBranchBooking.applyPatientBranchBookingSchema(db);
  await branchCheckIn.applyBranchCheckInSchema(db);
  await clinicSchedule.applySlotCapacitySchema(db);

  const main = await db.query(`SELECT id FROM clinic_branches WHERE is_main`);
  const branchId = main.rows[0].id;
  const todayResult = await db.query(
    `SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date::text AS clinic_today`
  );
  const today = String(todayResult.rows[0].clinic_today).slice(0, 10);
  await db.query(
    `INSERT INTO clinic_schedule_days (branch_id, schedule_date, mode, open_time, close_time)
     VALUES ($1, $2::date, 'custom', '13:00', '15:00')
     ON CONFLICT (branch_id, schedule_date) DO UPDATE
       SET mode = EXCLUDED.mode, open_time = EXCLUDED.open_time, close_time = EXCLUDED.close_time`,
    [branchId, today]
  );

  async function addUser(role, email, first, rfid) {
    const result = await db.query(
      `INSERT INTO users (first_name, last_name, email, phone, password_hash, role, is_verified, status, rfid_tag, patient_category)
       VALUES ($1, 'Slot', $2, $3, 'synthetic-hash', $4, TRUE, 'Active', $5, 'Regular')
       RETURNING id`,
      [first, email, `09${Math.floor(Math.random() * 1e8)}`, role, rfid || null]
    );
    return result.rows[0].id;
  }

  const scheduledId = await addUser("patient", "sched.slot@example.test", "Sched", "AABBCCDDEE11");
  const walkA = await addUser("patient", "walka.slot@example.test", "WalkA", "AABBCCDDEE12");
  const walkB = await addUser("patient", "walkb.slot@example.test", "WalkB", "AABBCCDDEE13");
  const walkC = await addUser("patient", "walkc.slot@example.test", "WalkC", "AABBCCDDEE14");
  const lateOnly = await addUser("patient", "late.slot@example.test", "Late", "AABBCCDDEE15");
  const nonePatient = await addUser("patient", "none.slot@example.test", "None", "AABBCCDDEE21");
  const raceOne = await addUser("patient", "race1.slot@example.test", "RaceOne", "AABBCCDDEE16");
  const raceTwo = await addUser("patient", "race2.slot@example.test", "RaceTwo", "AABBCCDDEE17");
  const fifoFirst = await addUser("patient", "fifo1.slot@example.test", "FifoOne", "AABBCCDDEE18");
  const fifoSecond = await addUser("patient", "fifo2.slot@example.test", "FifoTwo", "AABBCCDDEE19");
  const dupPatient = await addUser("patient", "dup.slot@example.test", "Dup", "AABBCCDDEE20");
  const staffId = await addUser("staff", "staff.slot@example.test", "Staff", null);
  const dentistUserId = await addUser("dentist", "dent.slot@example.test", "Dent", null);
  await db.query(
    `INSERT INTO admin_portal_dentist_profiles (user_id, catalog_dentist_id) VALUES ($1, 'dr-sarah-cruz')`,
    [String(dentistUserId)]
  );
  await db.query(`INSERT INTO clinic_branch_assignments (user_id, branch_id) VALUES ($1, $2), ($3, $2)`, [
    staffId,
    branchId,
    dentistUserId,
  ]);

  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
     ) VALUES (
       $1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz',
       $2::date, '13:30'::time, 'self_pay', 500, 'confirmed', $3
     )`,
    [String(scheduledId), today, branchId]
  );

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const sameSlot = await staffCheckIn.createWalkInAppointmentForPatient(
      client,
      { id: walkA, first_name: "WalkA", last_name: "Slot", phone: null, email: null },
      { branchId, appointmentDate: today, preferredTime: "13:30:00" }
    );
    await client.query("COMMIT");
    assert.equal(String(sameSlot.appointment_time).slice(0, 5), "13:30");
    assert.equal(Boolean(sameSlot._walkInCreated), true);
  } finally {
    client.release();
  }

  const occup = await db.query(
    `SELECT COUNT(*)::int AS count FROM patient_portal_appointments
     WHERE branch_id = $1 AND appointment_date = $2::date AND appointment_time = '13:30'::time
       AND status NOT IN ('cancelled', 'no_show', 'rescheduled')`,
    [branchId, today]
  );
  assert.equal(occup.rows[0].count, 2);

  const nextClient = await db.connect();
  try {
    await nextClient.query("BEGIN");
    const routed = await staffCheckIn.createWalkInAppointmentForPatient(
      nextClient,
      { id: walkB, first_name: "WalkB", last_name: "Slot", phone: null, email: null },
      { branchId, appointmentDate: today, preferredTime: "13:30:00" }
    );
    await nextClient.query("COMMIT");
    assert.equal(String(routed.appointment_time).slice(0, 5), "14:00");
  } finally {
    nextClient.release();
  }

  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
     ) VALUES
       ($1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $4::date, '14:00'::time, 'self_pay', 500, 'confirmed', $5),
       ($2, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $4::date, '13:00'::time, 'self_pay', 500, 'confirmed', $5),
       ($3, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $4::date, '14:30'::time, 'self_pay', 500, 'confirmed', $5)`,
    [String(walkC), String(lateOnly), String(fifoFirst), today, branchId]
  );
  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
     )
     SELECT $1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $2::date, '13:00'::time, 'self_pay', 500, 'confirmed', $3
     WHERE NOT EXISTS (
       SELECT 1 FROM patient_portal_appointments
       WHERE user_id = $1 AND appointment_date = $2::date AND appointment_time = '13:00'::time
     )`,
    [String(fifoSecond), today, branchId]
  );

  const fillTimes = ["13:00", "14:00", "14:30"];
  for (const time of fillTimes) {
    const count = await db.query(
      `SELECT COUNT(*)::int AS count FROM patient_portal_appointments
       WHERE branch_id = $1 AND appointment_date = $2::date AND appointment_time = $3::time
         AND status NOT IN ('cancelled', 'no_show', 'rescheduled')`,
      [branchId, today, time]
    );
    while (count.rows[0].count < 2) {
      const filler = await addUser("patient", `fill.${time}.${count.rows[0].count}@example.test`, "Fill", null);
      await db.query(
        `INSERT INTO patient_portal_appointments (
           user_id, service_id, service_name, dentist_id, dentist_name,
           appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
         ) VALUES (
           $1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz',
           $2::date, $3::time, 'self_pay', 500, 'confirmed', $4
         )`,
        [String(filler), today, time, branchId]
      );
      count.rows[0].count += 1;
    }
  }

  const noneClient = await db.connect();
  try {
    await noneClient.query("BEGIN");
    await assert.rejects(
      () =>
        staffCheckIn.createWalkInAppointmentForPatient(
          noneClient,
          { id: nonePatient, first_name: "None", last_name: "Slot", phone: null, email: null },
          { branchId, appointmentDate: today, preferredTime: "13:30:00" }
        ),
      /No walk-in slots available today/
    );
    await noneClient.query("ROLLBACK");
  } finally {
    noneClient.release();
  }

  const app = express();
  app.use(express.json());
  app.use(
    "/api/staff",
    createStaffPortalRouter({
      db,
      authenticateToken,
      notifyStaff: async () => {},
      notifyDentist: async () => {},
    })
  );
  app.use("/api/dentist", createDentistPortalRouter({ db, authenticateToken }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { jwtSecret } = resolveAppSecrets(process.env);
  const staffToken = jwt.sign({ id: String(staffId), role: "staff" }, jwtSecret, { expiresIn: "1h" });
  const dentistToken = jwt.sign({ id: String(dentistUserId), role: "dentist" }, jwtSecret, { expiresIn: "1h" });

  async function request(method, urlPath, { token, body } = {}) {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  }

  const fifoDay = "2099-03-03";
  await db.query(
    `INSERT INTO clinic_schedule_days (branch_id, schedule_date, mode, open_time, close_time)
     VALUES ($1, $2::date, 'custom', '09:00', '12:00')
     ON CONFLICT (branch_id, schedule_date) DO NOTHING`,
    [branchId, fifoDay]
  );

  const raceClientA = await db.connect();
  const raceClientB = await db.connect();
  const [raceLeft, raceRight] = await Promise.all([
    (async () => {
      try {
        await raceClientA.query("BEGIN");
        const row = await staffCheckIn.createWalkInAppointmentForPatient(
          raceClientA,
          { id: raceOne, first_name: "RaceOne", last_name: "Slot" },
          { branchId, appointmentDate: fifoDay, preferredTime: "09:00:00" }
        );
        await raceClientA.query("COMMIT");
        return row;
      } catch (error) {
        await raceClientA.query("ROLLBACK").catch(() => {});
        throw error;
      }
    })(),
    (async () => {
      try {
        await raceClientB.query("BEGIN");
        const row = await staffCheckIn.createWalkInAppointmentForPatient(
          raceClientB,
          { id: raceTwo, first_name: "RaceTwo", last_name: "Slot" },
          { branchId, appointmentDate: fifoDay, preferredTime: "09:00:00" }
        );
        await raceClientB.query("COMMIT");
        return row;
      } catch (error) {
        await raceClientB.query("ROLLBACK").catch(() => {});
        throw error;
      }
    })(),
  ]);
  raceClientA.release();
  raceClientB.release();
  const raceTimes = [String(raceLeft.appointment_time).slice(0, 5), String(raceRight.appointment_time).slice(0, 5)].sort();
  assert.deepEqual(raceTimes, ["09:00", "09:00"]);
  const raceCount = await db.query(
    `SELECT COUNT(*)::int AS count FROM patient_portal_appointments
     WHERE branch_id = $1 AND appointment_date = $2::date AND appointment_time = '09:00'::time
       AND status NOT IN ('cancelled', 'no_show', 'rescheduled')`,
    [branchId, fifoDay]
  );
  assert.equal(raceCount.rows[0].count, 2);

  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
     ) VALUES
       ($1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $3::date, '10:00'::time, 'self_pay', 500, 'confirmed', $4),
       ($2, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz', $3::date, '10:00'::time, 'self_pay', 500, 'confirmed', $4)`,
    [String(fifoFirst), String(fifoSecond), today, branchId]
  );

  await db.query(
    `UPDATE patient_portal_appointments
     SET appointment_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date
     WHERE user_id::text IN ($1, $2)`,
    [String(fifoFirst), String(fifoSecond)]
  );

  const fifoAppointments = await db.query(
    `SELECT id, user_id FROM patient_portal_appointments
     WHERE user_id::text IN ($1, $2) AND appointment_time = '10:00'::time
     ORDER BY user_id::text`,
    [String(fifoFirst), String(fifoSecond)]
  );
  assert.equal(fifoAppointments.rows.length >= 2, true);

  const firstFifo = fifoAppointments.rows.find((row) => String(row.user_id) === String(fifoFirst));
  const secondFifo = fifoAppointments.rows.find((row) => String(row.user_id) === String(fifoSecond));
  const fifoA = await request("POST", "/api/staff/check-in", {
    token: staffToken,
    body: { method: "rfid", appointmentId: firstFifo.id },
  });
  const fifoB = await request("POST", "/api/staff/check-in", {
    token: staffToken,
    body: { method: "qr", appointmentId: secondFifo.id },
  });
  assert.equal(fifoA.status, 201, JSON.stringify(fifoA.body));
  assert.equal(fifoB.status, 201, JSON.stringify(fifoB.body));
  const staffQueue = await request("GET", "/api/staff/queue", { token: staffToken });
  const dentistQueue = await request("GET", "/api/dentist/queue", { token: dentistToken });
  assert.equal(staffQueue.status, 200, JSON.stringify(staffQueue.body));
  assert.equal(dentistQueue.status, 200, JSON.stringify(dentistQueue.body));
  const tenStaff = (staffQueue.body.queue || []).filter((row) =>
    String(row.appointment?.time || "").startsWith("10:00")
  );
  const tenDentist = (dentistQueue.body.queue || []).filter((row) =>
    String(row.appointmentTime || row.appointment?.time || "").startsWith("10:00")
  );
  assert.equal(tenStaff[0].token, fifoA.body.queue.token);
  assert.equal(tenStaff[1].token, fifoB.body.queue.token);
  assert.equal(tenDentist.length, 2, JSON.stringify(dentistQueue.body));
  assert.equal(tenDentist[0].token, fifoA.body.queue.token);
  assert.equal(tenDentist[1].token, fifoB.body.queue.token);

  await db.query(
    `INSERT INTO patient_portal_appointments (
       user_id, service_id, service_name, dentist_id, dentist_name,
       appointment_date, appointment_time, coverage_type, estimated_cost, status, branch_id
     ) VALUES (
       $1, 'cleaning', 'Cleaning', 'dr-sarah-cruz', 'Dr. Sarah Cruz',
       (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date, '11:00'::time, 'self_pay', 500, 'confirmed', $2
     ) RETURNING id`,
    [String(dupPatient), branchId]
  );
  const dupAppt = await db.query(
    `SELECT id FROM patient_portal_appointments WHERE user_id::text = $1 ORDER BY id DESC LIMIT 1`,
    [String(dupPatient)]
  );
  const [dupOne, dupTwo] = await Promise.all([
    request("POST", "/api/staff/check-in", {
      token: staffToken,
      body: { method: "rfid", rfidTag: "AABBCCDDEE20" },
    }),
    request("POST", "/api/staff/check-in", {
      token: staffToken,
      body: { method: "qr", appointmentId: dupAppt.rows[0].id },
    }),
  ]);
  assert.ok([200, 201].includes(dupOne.status), JSON.stringify(dupOne.body));
  assert.ok([200, 201].includes(dupTwo.status), JSON.stringify(dupTwo.body));
  const dupCount = await db.query(
    `SELECT COUNT(*)::int AS count FROM patient_portal_queue_entries
     WHERE appointment_id = $1 AND status NOT IN ('completed', 'no_show')`,
    [dupAppt.rows[0].id]
  );
  assert.equal(dupCount.rows[0].count, 1);
});
