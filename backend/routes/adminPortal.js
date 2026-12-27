"use strict";

const crypto = require("crypto");
const path = require("path");
const bcrypt = require("bcrypt");
const express = require("express");
const { attachAdminDocumentSyncRoutes } = require("./adminDocumentSync");
const { attachAdminBackupRoutes } = require("./adminBackup");
const { attachClinicBranchRoutes } = require("./clinicBranches");
const clinicBranches = require("../services/clinicBranches");
const { attachDentalAuthorizationRoutes } = require("./dentalAuthorization");
const recordAccess = require("../services/recordAccess");
const prescriptions = require("../services/prescriptions");
const { attachAdminCommandCenterRoutes } = require("./adminCommandCenter");
const { attachClinicScheduleRoutes } = require("./clinicSchedule");
const { attachAdminDependentRoutes } = require("./adminDependents");
const { writeAdminAudit } = require("../services/adminAudit");
const clinicalPatients = require("../services/clinicalPatients");
const patientData = require("../services/patientData");
const { insertPatientNotification } = require("../services/patientPortalNotifications");
const { loadAdminAnalytics, isMissingRelation: analyticsMissingRelation } = require("../services/adminAnalytics");
const { renderAdminAnalyticsExport } = require("../services/adminAnalyticsExport");
const patientRecordExport = require("../services/patientRecordExport");
const { buildAdminOtpMailStatus } = require("../services/otpMailStatus");
const { updatePasswordHash } = require("../services/sessionRevocation");
const dashboardOps = require("../services/dashboardOps");

const APPOINTMENT_ACTIONS = new Set([
  "approve",
  "deny",
  "cancel",
  "complete",
  "no_show",
  "reschedule",
]);
const ACCOUNT_ROLES = new Set(["admin", "dentist", "staff", "patient"]);
const SETTINGS_KEYS = ["clinic", "appointments", "notifications", "general", "sms"];
const ROLE_PERMISSIONS = [
  {
    role: "admin",
    description: "Full clinic access including accounts, settings, analytics, and system sync.",
  },
  {
    role: "dentist",
    description: "Clinical schedule and patient treatment visibility for assigned appointments.",
  },
  {
    role: "staff",
    description: "Front-desk queue, appointment requests, and patient registration tools.",
  },
  {
    role: "patient",
    description: "Personal portal access for appointments, records, and notifications.",
  },
];

function stringValue(value, maxLength = 500) {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function normalizeEmail(value) {
  const email = stringValue(value, 254)?.toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

const INCOMPLETE_EMAIL_MESSAGE = "Enter a complete email address, including the full domain.";

function emailFieldMessage(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "Enter an email address.";
  }
  const email = value.trim().toLowerCase();
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return null;
  }
  const domain = email.includes("@") ? email.slice(email.indexOf("@") + 1) : "";
  if (domain && !domain.includes(".")) {
    return INCOMPLETE_EMAIL_MESSAGE;
  }
  return "Enter a valid email address.";
}

function accountFieldErrors(body) {
  const firstName = stringValue(body?.firstName, 80);
  const lastName = stringValue(body?.lastName, 80);
  const emailMessage = emailFieldMessage(body?.email);
  const email = emailMessage ? null : normalizeEmail(body?.email);
  const phone = parseManageUserMobile(body?.phone);
  const password = typeof body?.password === "string" ? body.password : null;
  const fields = {};
  if (!firstName) fields.firstName = "Enter a first name.";
  if (!lastName) fields.lastName = "Enter a last name.";
  if (emailMessage) fields.email = emailMessage;
  if (!phone) {
    const raw = typeof body?.phone === "string" ? body.phone.trim() : "";
    fields.phone = raw ? PH_MOBILE_MESSAGE : "Enter a mobile number.";
  }
  if (password && password.length < 10) {
    fields.password = "Password must be at least 10 characters long.";
  }
  return { fields, firstName, lastName, email, phone, password };
}

function rejectAccountFields(res, fields) {
  const message = fields.firstName || fields.lastName || fields.email || fields.phone || fields.password;
  return res.status(400).json({ message, fields });
}

function normalizePhone(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const digits = String(value).replace(/\D/g, "");
  if (!digits) {
    return null;
  }

  return /^0\d{10}$/.test(digits) ? `63${digits.slice(1)}` : digits;
}

const PH_MOBILE_PATTERN = /^09[0-9]{9}$/;
const PH_MOBILE_MESSAGE = "Enter a valid 11-digit mobile number starting with 09.";

function parseManageUserMobile(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const raw = String(value).trim();
  if (!raw) {
    return null;
  }
  if (/[A-Za-z]/.test(raw)) {
    return null;
  }

  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 11 || !PH_MOBILE_PATTERN.test(digits)) {
    return null;
  }
  return digits;
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isTime(value) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) {
    return false;
  }

  const [hours, minutes] = value.split(":").map(Number);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function isTodayOrLater(value) {
  return isIsoDate(value) && value >= new Date().toISOString().slice(0, 10);
}

function numericId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function count(row, key = "count") {
  return Number.parseInt(row?.[key] || "0", 10);
}

function csvCell(value) {
  const normalized = value === null || value === undefined ? "" : String(value);
  return `"${normalized.replaceAll('"', '""')}"`;
}

function isMissingRelation(error) {
  return error?.code === "42P01";
}

function migrationUnavailable(res, resource = "Admin portal") {
  return res.status(503).json({
    message: `${resource} tables are not available. Run the admin portal migration.`,
  });
}

function parsePagination(query, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const page = Math.max(1, Number.parseInt(query?.page, 10) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, Number.parseInt(query?.limit, 10) || defaultLimit)
  );
  return { page, limit, offset: (page - 1) * limit };
}

function mapStatusFilter(status) {
  const normalized = stringValue(status, 40)?.toLowerCase();
  if (!normalized || normalized === "all") {
    return null;
  }
  return normalized;
}

function patientPendingApprovalSql(alias) {
  return `LOWER(${alias}.role) = 'patient'
    AND COALESCE(${alias}.is_archived, FALSE) = FALSE
    AND LOWER(COALESCE(${alias}.status, 'pending')) IN ('pending', 'unverified')`;
}

function patientSuspendedUnarchivedSql(alias) {
  return `LOWER(${alias}.role) = 'patient'
    AND COALESCE(${alias}.is_archived, FALSE) = FALSE
    AND LOWER(COALESCE(${alias}.status, '')) = 'suspended'`;
}

function patientApprovedSql(alias) {
  return `LOWER(${alias}.role) = 'patient'
    AND COALESCE(${alias}.is_archived, FALSE) = FALSE
    AND LOWER(COALESCE(${alias}.status, 'active')) IN ('active', 'operational')
    AND ${alias}.is_verified = TRUE`;
}

function statusFilterClause(alias, status, params, { role } = {}) {
  const normalized = mapStatusFilter(status);
  if (!normalized) {
    return null;
  }

  if (normalized === "pending") {
    if (role === "patient") {
      return `LOWER(COALESCE(${alias}.status, 'pending')) IN ('pending', 'unverified')`;
    }
    return `(${alias}.is_verified = FALSE OR LOWER(COALESCE(${alias}.status, 'active')) IN ('pending', 'unverified'))`;
  }
  if (normalized === "approved") {
    return `LOWER(COALESCE(${alias}.status, 'active')) IN ('active', 'operational') AND ${alias}.is_verified = TRUE`;
  }
  if (normalized === "active") {
    return `LOWER(COALESCE(${alias}.status, 'active')) = 'active' AND ${alias}.is_verified = TRUE`;
  }
  if (normalized === "inactive") {
    return `LOWER(COALESCE(${alias}.status, 'active')) IN ('inactive', 'disabled', 'suspended')`;
  }

  params.push(normalized);
  return `LOWER(COALESCE(${alias}.status, 'active')) = $${params.length}`;
}

function mapAccount(row, extras = {}) {
  const firstName = row.first_name || "";
  const lastName = row.last_name || "";
  const payload = {
    id: row.id,
    firstName,
    lastName,
    fullName: row.full_name || `${firstName} ${lastName}`.trim(),
    email: row.email || "",
    phone: row.phone || "",
    role: (row.role || "").toLowerCase(),
    status: (row.status || "active").toLowerCase(),
    verified: Boolean(row.is_verified),
    createdAt: row.created_at || null,
    patientId: extras.patientId ?? row.patient_id ?? null,
    patientCategory: extras.patientCategory ?? row.patient_category ?? null,
    archivedAt: extras.archivedAt ?? row.archived_at ?? null,
    isArchived: Boolean(extras.isArchived ?? row.is_archived),
  };

  if (row.last_visit !== undefined || extras.lastVisit !== undefined) {
    payload.lastVisit = extras.lastVisit ?? row.last_visit ?? null;
  }
  if (row.specialization !== undefined || extras.specialization !== undefined) {
    payload.specialization = extras.specialization ?? row.specialization ?? "";
  }
  if (row.schedule_notes !== undefined || extras.scheduleNotes !== undefined) {
    payload.scheduleNotes = extras.scheduleNotes ?? row.schedule_notes ?? "";
  }
  if (row.license_number !== undefined || extras.licenseNumber !== undefined) {
    payload.licenseNumber = extras.licenseNumber ?? row.license_number ?? "";
    payload.licenseVerified = Boolean(extras.licenseVerified ?? row.license_verified);
  }
  if (extras.canApproveCrossBranchAccess !== undefined) {
    payload.canApproveCrossBranchAccess = extras.canApproveCrossBranchAccess === true;
  }
  if (extras.authorizationCredentialStatus !== undefined) {
    payload.authorizationCredentialStatus = extras.authorizationCredentialStatus || "none";
    payload.setupRequired = extras.setupRequired === true;
    payload.credentialConfigured = extras.credentialConfigured === true;
    payload.credentialViewable = extras.credentialViewable === true;
    if (extras.encryptionAvailable !== undefined) {
      payload.encryptionAvailable = extras.encryptionAvailable !== false;
    }
    if (extras.credentialHashSchemaReady !== undefined) {
      payload.credentialHashSchemaReady = extras.credentialHashSchemaReady === true;
    }
    if (extras.credentialSecretSchemaReady !== undefined) {
      payload.credentialSecretSchemaReady = extras.credentialSecretSchemaReady === true;
    }
    if (extras.credentialStorageReady !== undefined) {
      payload.credentialStorageReady = extras.credentialStorageReady === true;
    }
    if (extras.credentialSaveReady !== undefined) {
      payload.credentialSaveReady = extras.credentialSaveReady === true;
    }
    if (extras.credentialSetupCode !== undefined) {
      payload.credentialSetupCode = extras.credentialSetupCode || null;
    }
    if (extras.credentialSetupMessage !== undefined) {
      payload.credentialSetupMessage = extras.credentialSetupMessage || null;
    }
  }
  if (row.catalog_dentist_id !== undefined || extras.catalogDentistId !== undefined) {
    payload.catalogDentistId = extras.catalogDentistId ?? row.catalog_dentist_id ?? null;
  }
  if (extras.position !== undefined || row.operational_role !== undefined) {
    payload.position = extras.position || row.operational_role || "";
    payload.operationalRole = extras.operationalRole || row.operational_role || payload.position || "";
  }
  if (extras.dateOfBirth !== undefined || row.date_of_birth !== undefined) {
    payload.dateOfBirth =
      patientData.calendarDate(extras.dateOfBirth ?? row.date_of_birth) || null;
  }
  if (extras.gender !== undefined || row.gender !== undefined) {
    payload.gender = extras.gender ?? row.gender ?? "";
  }
  if (extras.age !== undefined || row.age !== undefined) {
    payload.age = extras.age ?? row.age ?? null;
  }
  if (extras.lastTreatment !== undefined || row.last_treatment !== undefined) {
    payload.lastTreatment = extras.lastTreatment ?? row.last_treatment ?? "";
  }
  if (extras.passwordStatus !== undefined || row.password_status !== undefined) {
    payload.passwordStatus = extras.passwordStatus ?? row.password_status ?? null;
  }

  return payload;
}

function mapAppointment(row) {
  return {
    id: row.id,
    patientId: row.user_id,
    patientName: row.patient_name || "Patient",
    patientEmail: row.patient_email || null,
    patientPhone: row.patient_phone || null,
    treatment: row.service_name,
    dentistId: row.dentist_id,
    dentist: row.dentist_name,
    date: row.appointment_date,
    time: row.appointment_time || null,
    branchId: row.branch_id || null,
    branchName: row.branch_name || null,
    branchStatus: row.branch_status || null,
    reviewReason:
      row.branch_status === "inactive"
        ? "branch_inactive"
        : row.appointment_time == null && ["pending", "confirmed", "checked_in"].includes(String(row.status || "").toLowerCase())
          ? "missing_time"
          : null,
    location: row.clinic_location,
    status: row.status,
    notes: row.notes || "",
    estimatedCost: row.estimated_cost === undefined ? undefined : Number(row.estimated_cost),
    createdAt: row.created_at,
  };
}

async function notifyPatient(client, payload) {
  try {
    await insertPatientNotification(client, payload);
  } catch (error) {
    if (error.code !== "42P01") {
      throw error;
    }
  }
}

function patientPasswordStatusLabel({ hasPassword, resetPending }) {
  if (resetPending) {
    return "Reset pending";
  }
  return hasPassword ? "Password set" : "No password set";
}

async function overlayPatientPasswordStatus(db, accounts) {
  if (!Array.isArray(accounts) || !accounts.length) {
    return;
  }

  const ids = accounts.map((account) => String(account.id)).filter(Boolean);
  if (!ids.length) {
    return;
  }

  const hasPasswordById = new Map();
  try {
    const result = await db.query(
      `SELECT id::text AS id,
              (password_hash IS NOT NULL AND BTRIM(password_hash) <> '') AS has_password
       FROM users
       WHERE id::text = ANY($1::text[])`,
      [ids]
    );
    for (const row of result.rows) {
      hasPasswordById.set(String(row.id), Boolean(row.has_password));
    }
  } catch (error) {
    if (error?.code !== "42703") {
      throw error;
    }
  }

  const pendingIds = new Set();
  try {
    const pending = await db.query(
      `SELECT user_id
       FROM password_reset_requests
       WHERE user_id = ANY($1::text[])
         AND used_at IS NULL
         AND invalidated_at IS NULL
         AND expires_at > CURRENT_TIMESTAMP`,
      [ids]
    );
    for (const row of pending.rows) {
      pendingIds.add(String(row.user_id));
    }
  } catch (error) {
    if (error?.code !== "42P01") {
      throw error;
    }
  }

  for (const account of accounts) {
    const id = String(account.id);
    account.passwordStatus = patientPasswordStatusLabel({
      hasPassword: hasPasswordById.get(id) === true,
      resetPending: pendingIds.has(id),
    });
  }
}

function requireAdminAccount(db) {
  return async (req, res, next) => {
    const tokenUserId = req.user?.id;
    if (!tokenUserId) {
      return res.status(401).json({ message: "A valid administrator session is required." });
    }

    try {
      let result;
      try {
        result = await db.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, password_hash, created_at
           FROM users
           WHERE id::text = $1
             AND LOWER(role) = 'admin'
             AND is_verified = TRUE
             AND COALESCE(is_archived, FALSE) = FALSE
             AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')
           LIMIT 1`,
          [String(tokenUserId)]
        );
      } catch (error) {
        if (error?.code !== "42703") throw error;
        result = await db.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, password_hash, created_at
           FROM users
           WHERE id::text = $1
             AND LOWER(role) = 'admin'
             AND is_verified = TRUE
             AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')
           LIMIT 1`,
          [String(tokenUserId)]
        );
      }

      if (!result.rows.length) {
        return res.status(403).json({
          message: "This dashboard is available to active administrator accounts only.",
        });
      }

      // Database record is the authorization source of truth; never trust JWT role alone.
      req.admin = result.rows[0];
      return next();
    } catch (error) {
      console.error("Admin authorization error:", error.message);
      return res.status(500).json({ message: "Unable to validate administrator access." });
    }
  };
}

function searchClause(alias, search, params, { includePatientId = false } = {}) {
  if (!search) {
    return null;
  }
  params.push(`%${search}%`);
  const fields = [
    `${alias}.first_name ILIKE $${params.length}`,
    `${alias}.last_name ILIKE $${params.length}`,
    `${alias}.email ILIKE $${params.length}`,
    `${alias}.phone ILIKE $${params.length}`,
    `${alias}.id::text ILIKE $${params.length}`,
  ];
  if (includePatientId) {
    fields.push(`COALESCE(${alias}.patient_id, '') ILIKE $${params.length}`);
  }
  return `(${fields.join("\n    OR ")})`;
}

async function countActiveAdmins(client) {
  const result = await client.query(
    `SELECT COUNT(*) AS count
     FROM users
     WHERE LOWER(role) = 'admin'
       AND is_verified = TRUE
       AND COALESCE(is_archived, FALSE) = FALSE
       AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended')`
  );
  return count(result.rows[0]);
}

function createAdminPortalRouter({
  db,
  authenticateToken,
  passwordResetService,
  emailDeliveryIsConfigured,
  notifyAdmin = null,
  clinicSms = null,
}) {
  const router = express.Router();

  router.use(authenticateToken, requireAdminAccount(db));
  attachClinicBranchRoutes(router, { db });

  attachAdminDocumentSyncRoutes(router, {
    db,
    uploadDirectory: path.join(process.cwd(), "uploads", "admin-document-sync"),
  });
  attachAdminCommandCenterRoutes(router, { db, passwordResetService });
  attachClinicScheduleRoutes(router, { db });
  attachAdminDependentRoutes(router, { db });
  attachAdminBackupRoutes(router, { db });
  attachDentalAuthorizationRoutes(router, { db, role: "admin" });

  router.get("/dashboard", async (req, res) => {
    try {
      const selected = await dashboardOps.resolveAdminDashboardBranch(db, req.query.branchId);
      const floor = await dashboardOps.loadFloorMetrics(db, { branchId: selected.branchId });
      const schedulePreview = await dashboardOps.loadSchedulePreview(db, { branchId: selected.branchId });
      const dentistAvailability = await dashboardOps.loadDentistAvailability(db, {
        branchId: selected.branchId,
      });
      const [
        patientsResult,
        dentistsResult,
        staffResult,
        totalUsersResult,
        pendingAccountsResult,
        cancelledTodayResult,
        archivedResult,
        alertsResult,
        thisMonthResult,
        previousMonthResult,
        healthCheck,
      ] = await Promise.all([
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE LOWER(role) = 'patient'
             AND COALESCE(is_archived, FALSE) = FALSE`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE LOWER(role) = 'dentist'
             AND is_verified = TRUE
             AND COALESCE(is_archived, FALSE) = FALSE
             AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended', 'rejected')`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE LOWER(role) = 'staff'
             AND is_verified = TRUE
             AND COALESCE(is_archived, FALSE) = FALSE
             AND LOWER(COALESCE(status, 'active')) NOT IN ('inactive', 'disabled', 'suspended', 'rejected')`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE COALESCE(is_archived, FALSE) = FALSE
             AND LOWER(role) IN ('admin', 'dentist', 'staff', 'patient')`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE ${patientPendingApprovalSql("users")}`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM patient_portal_appointments AS appointment
           WHERE ${dashboardOps.appointmentTodaySql("appointment")}
             AND appointment.status = 'cancelled'
             ${selected.branchId ? "AND appointment.branch_id = $1" : ""}`,
          selected.branchId ? [selected.branchId] : []
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE COALESCE(is_archived, FALSE) = TRUE`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM admin_portal_notifications
           WHERE user_id = $1 AND read_at IS NULL`,
          [String(req.admin.id)]
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE LOWER(role) = 'patient'
             AND COALESCE(is_archived, FALSE) = FALSE
             AND created_at >= date_trunc('month', CURRENT_TIMESTAMP)
             AND created_at < date_trunc('month', CURRENT_TIMESTAMP) + INTERVAL '1 month'`
        ),
        db.query(
          `SELECT COUNT(*) AS count
           FROM users
           WHERE LOWER(role) = 'patient'
             AND COALESCE(is_archived, FALSE) = FALSE
             AND created_at >= date_trunc('month', CURRENT_TIMESTAMP) - INTERVAL '1 month'
             AND created_at < date_trunc('month', CURRENT_TIMESTAMP)`
        ),
        db.query("SELECT 1").then(() => true).catch(() => false),
      ]);

      const thisMonth = count(thisMonthResult.rows[0]);
      const previousMonth = count(previousMonthResult.rows[0]);
      const monthGrowth =
        previousMonth === 0 ? 0 : Number((((thisMonth - previousMonth) / previousMonth) * 100).toFixed(1));

      return res.json({
        welcomeName:
          `${req.admin.first_name || ""} ${req.admin.last_name || ""}`.trim() || "Administrator",
        date: floor.clinicDate,
        clinicDate: floor.clinicDate,
        timezone: floor.timezone,
        selectedBranch: {
          id: selected.branchId,
          name: selected.label,
          allBranches: !selected.branchId,
        },
        branches: selected.branches.map((branch) => ({
          id: branch.id,
          name: branch.name,
          status: branch.status,
          isMain: Boolean(branch.isMain),
        })),
        systemStatus: healthCheck ? "online" : "offline",
        schedulePreview,
        dentistAvailability,
        metrics: {
          totalUsers: count(totalUsersResult.rows[0]),
          totalPatients: count(patientsResult.rows[0]),
          activePatients: count(patientsResult.rows[0]),
          appointmentsToday: floor.bookedToday,
          bookedToday: floor.bookedToday,
          checkedIn: floor.checkedIn,
          waiting: floor.waiting,
          inTreatment: floor.inTreatment,
          patientsInQueue: floor.checkedIn + floor.waiting + floor.inTreatment,
          activeDentists: count(dentistsResult.rows[0]),
          activeStaff: count(staffResult.rows[0]),
          pendingAccountApprovals: count(pendingAccountsResult.rows[0]),
          pendingRequests: floor.pendingRequests,
          pendingHmoVerification: floor.pendingHmoVerification,
          completedToday: floor.completedToday,
          noShowToday: floor.noShowToday,
          cancelledToday: count(cancelledTodayResult.rows[0]),
          archivedRecords: count(archivedResult.rows[0]),
          systemAlerts: count(alertsResult.rows[0]),
          monthGrowth,
        },
      });
    } catch (error) {
      if (error.status === 400) {
        return res.status(400).json({ message: error.message });
      }
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dashboard error:", error.message);
      return res.status(500).json({ message: "Unable to load the admin dashboard." });
    }
  });

  async function ensureLicenseVerifiedColumn() {
    try {
      await db.query(
        `ALTER TABLE admin_portal_dentist_profiles
         ADD COLUMN IF NOT EXISTS license_verified BOOLEAN NOT NULL DEFAULT FALSE`
      );
    } catch (error) {
      if (error?.code !== "42P01") throw error;
    }
  }

  async function listAccountsByRole(req, res, role) {
    if (role === "dentist") {
      await ensureLicenseVerifiedColumn();
    }
    const search = stringValue(req.query.search, 100);
    const { page, limit, offset } = parsePagination(req.query);

    async function load(includePatientIdentity) {
      const params = [];
      const clauses = [
        `LOWER(account.role) = '${role}'`,
        "COALESCE(account.is_archived, FALSE) = FALSE",
      ];

      const statusClause = statusFilterClause("account", req.query.status, params, { role });
      if (statusClause) {
        clauses.push(statusClause);
      }

      const searchSql = searchClause("account", search, params, {
        includePatientId: role === "patient" && includePatientIdentity,
      });
      if (searchSql) {
        clauses.push(searchSql);
      }

      const whereSql = clauses.join(" AND ");
      const countResult = await db.query(
        `SELECT COUNT(*) AS count
         FROM users AS account
         WHERE ${whereSql}`,
        params
      );

      const listParams = [...params, limit, offset];
      let selectSql;
      if (role === "patient") {
        const patientColumns = includePatientIdentity
          ? `,
            account.patient_id,
            account.patient_category`
          : "";
        const patientGroup = includePatientIdentity
          ? `,
            account.patient_id, account.patient_category`
          : "";
        selectSql = `
          SELECT
            account.id,
            account.first_name,
            account.last_name,
            account.email,
            account.phone,
            account.role,
            account.status,
            account.is_verified,
            account.created_at${patientColumns},
            CONCAT_WS(' ', account.first_name, account.last_name) AS full_name,
            MAX(appointment.appointment_date) AS last_visit,
            profile.date_of_birth,
            profile.gender,
            NULL AS last_treatment,
            CASE
              WHEN profile.date_of_birth IS NULL THEN NULL
              ELSE DATE_PART('year', AGE(profile.date_of_birth::timestamp))::int
            END AS age
          FROM users AS account
          LEFT JOIN patient_portal_appointments AS appointment
            ON appointment.user_id = account.id::text
          LEFT JOIN patient_portal_profiles AS profile
            ON profile.user_id = account.id::text
          WHERE ${whereSql}
          GROUP BY
            account.id, account.first_name, account.last_name, account.email, account.phone,
            account.role, account.status, account.is_verified, account.created_at${patientGroup},
            profile.date_of_birth, profile.gender
          ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
      } else if (role === "dentist") {
        selectSql = `
          SELECT
            account.id,
            account.first_name,
            account.last_name,
            account.email,
            account.phone,
            account.role,
            account.status,
            account.is_verified,
            account.created_at,
            CONCAT_WS(' ', account.first_name, account.last_name) AS full_name,
            profile.specialization,
            profile.schedule_notes,
            profile.license_number,
            profile.license_verified
          FROM users AS account
          LEFT JOIN admin_portal_dentist_profiles AS profile
            ON profile.user_id = account.id::text
          WHERE ${whereSql}
          ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
      } else if (role === "staff") {
        selectSql = `
          SELECT
            account.id,
            account.first_name,
            account.last_name,
            account.email,
            account.phone,
            account.role,
            account.status,
            account.is_verified,
            account.created_at,
            CONCAT_WS(' ', account.first_name, account.last_name) AS full_name,
            COALESCE(staff_profile.operational_role, 'Clinic Staff') AS operational_role
          FROM users AS account
          LEFT JOIN admin_portal_staff_profiles AS staff_profile
            ON staff_profile.user_id = account.id::text
          WHERE ${whereSql}
          ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
      } else {
        selectSql = `
          SELECT
            account.id,
            account.first_name,
            account.last_name,
            account.email,
            account.phone,
            account.role,
            account.status,
            account.is_verified,
            account.created_at,
            CONCAT_WS(' ', account.first_name, account.last_name) AS full_name
          FROM users AS account
          WHERE ${whereSql}
          ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
      }

      const result = await db.query(selectSql, listParams);
      const key = role === "patient" ? "patients" : role === "dentist" ? "dentists" : "staff";
      const accounts = result.rows.map((row) =>
        mapAccount(row, {
          position: row.operational_role || "",
          operationalRole: row.operational_role || "",
          dateOfBirth: row.date_of_birth || null,
          gender: row.gender || "",
          age: row.age ?? null,
          lastTreatment: row.last_treatment || "",
          lastVisit: row.last_visit || null,
          patientId: row.patient_id || null,
          patientCategory: row.patient_category || null,
        })
      );
      if (role === "patient") {
        await overlayPatientPasswordStatus(db, accounts);
      } else if (role === "staff" || role === "dentist") {
        await clinicBranches.attachAssignments(db, accounts);
      }
      if (role === "dentist") {
        await recordAccess.attachDentistAuthorization(db, accounts);
      }
      const payload = {
        page,
        limit,
        total: count(countResult.rows[0]),
        [key]: accounts,
      };
      if (role === "patient") {
        const [pendingCount, approvedCount, suspendedCount] = await Promise.all([
          db.query(`SELECT COUNT(*) AS count FROM users WHERE ${patientPendingApprovalSql("users")}`),
          db.query(`SELECT COUNT(*) AS count FROM users WHERE ${patientApprovedSql("users")}`),
          db.query(`SELECT COUNT(*) AS count FROM users WHERE ${patientSuspendedUnarchivedSql("users")}`),
        ]);
        payload.tabCounts = {
          pending: count(pendingCount.rows[0]),
          approved: count(approvedCount.rows[0]),
          suspended: count(suspendedCount.rows[0]),
        };
      }
      return payload;
    }

    try {
      try {
        return res.json(await load(true));
      } catch (error) {
        if (error?.code !== "42703" && !isMissingRelation(error)) {
          throw error;
        }
        return res.json(await load(false));
      }
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error(`Admin ${role} list error:`, error.message);
      return res.status(500).json({ message: `Unable to load ${role} records.` });
    }
  }

  router.get("/patients", (req, res) => listAccountsByRole(req, res, "patient"));
  router.get("/staff", (req, res) => listAccountsByRole(req, res, "staff"));
  router.get("/dentists", (req, res) => listAccountsByRole(req, res, "dentist"));

  async function loadClinicalExportRecords(req) {
    const search = stringValue(req.query.search, 100);
    const records = await clinicalPatients.listClinicalRecords(db, {
      search,
      limit: null,
      offset: 0,
    });
    return { search: search || "", records };
  }

  function sendClinicalExportError(res, error) {
    if (clinicalPatients.isMissingRelation(error)) {
      return res.status(503).json({
        message: "Clinical patient records are not available. Run npm run migrate:clinical-records, then restart the server.",
      });
    }
    console.error("Admin clinical record export error:", error.message);
    return res.status(500).json({ message: "Unable to export patient records." });
  }

  router.get("/clinical-records/export/preview", async (req, res) => {
    try {
      const { search, records } = await loadClinicalExportRecords(req);
      return res.json({
        search,
        total: records.length,
        records: records.map(patientRecordExport.previewRecord),
      });
    } catch (error) {
      return sendClinicalExportError(res, error);
    }
  });

  router.get("/clinical-records/export.xlsx", async (req, res) => {
    try {
      const { search, records } = await loadClinicalExportRecords(req);
      if (!records.length) {
        return res.status(400).json({ message: "No patient records match the current search." });
      }
      if (records.length > patientRecordExport.MAX_EXPORT_ROWS) {
        return res.status(413).json({
          message: `This search matches ${records.length} records. Narrow the search before exporting.`,
        });
      }
      const buffer = await patientRecordExport.buildPatientRecordsWorkbook(records);
      const filename = patientRecordExport.exportFilename();
      await writeAdminAudit(db, {
        actorId: req.admin?.id,
        actorName: `${req.admin?.first_name || ""} ${req.admin?.last_name || ""}`.trim(),
        actorRole: "admin",
        action: "export_clinical_records",
        targetType: "clinical_record_export",
        targetLabel: filename,
        result: "success",
        detail: `Exported ${records.length} clinical patient records${search ? " for the current search." : "."}`,
        ipAddress: req.ip,
      });
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Length", String(buffer.length));
      return res.status(200).send(buffer);
    } catch (error) {
      return sendClinicalExportError(res, error);
    }
  });

  router.get("/clinical-records", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    try {
      const records = await clinicalPatients.listClinicalRecords(db, {
        search,
        limit: Number.parseInt(req.query.limit, 10) || 50,
        offset: Number.parseInt(req.query.offset, 10) || 0,
      });
      return res.json({
        records,
        total: records.length,
        note: "Clinical patient records are maintained by dentists and staff. Administrators have view-only access.",
      });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.json({
          records: [],
          total: 0,
          setupRequired: true,
          message:
            "Clinical patient records are not available. Run npm run migrate:clinical-records, then restart the server.",
          note: "Clinical patient records are maintained by dentists and staff. Administrators have view-only access.",
        });
      }
      console.error("Admin clinical records error:", error.message);
      return res.status(500).json({
        message: "Unable to load clinical patient records.",
        detail: error.message,
      });
    }
  });

  router.get("/clinical-records/:id", async (req, res) => {
    const recordId = numericId(req.params.id);
    if (!recordId) {
      return res.status(400).json({ message: "A valid clinical record ID is required." });
    }
    try {
      const detail = await clinicalPatients.getClinicalRecord(db, recordId);
      if (!detail) {
        return res.status(404).json({ message: "Clinical patient record not found." });
      }

      let appointments = [];
      try {
        appointments = await clinicalPatients.listLinkedAppointments(db, detail.record, { limit: 100 });
      } catch (appointmentError) {
        console.warn("Admin clinical record appointments lookup failed:", appointmentError.message);
      }

      const patientNextAppointment = clinicalPatients.resolveNextAppointment(appointments);
      const treatments = (detail.treatments || []).map((row) => {
        const amountCharged = Number(row.amountCharged || 0);
        const amountPaid = Number(row.amountPaid || 0);
        const nextAppointment =
          clinicalPatients.resolveNextAppointment(appointments, row.treatmentDate) || patientNextAppointment;
        return {
          ...row,
          amountCharged,
          amountPaid,
          balance: Math.round((amountCharged - amountPaid) * 100) / 100,
          nextAppointment: nextAppointment
            ? {
                id: nextAppointment.id,
                date: nextAppointment.date,
                time: nextAppointment.time,
                treatment: nextAppointment.treatment,
                status: nextAppointment.status,
              }
            : null,
        };
      });

      let sourceDocuments = [];
      try {
        let sources;
        try {
          sources = await db.query(
            `SELECT id, original_name, mime_type, synced_at, approved_by_name
             FROM admin_portal_document_sync_jobs
             WHERE linked_patient_id = $1
               AND status = 'synced'
               AND stored_name IS NOT NULL
             ORDER BY synced_at DESC NULLS LAST, id DESC`,
            [String(recordId)]
          );
        } catch (sourceColumnError) {
          if (sourceColumnError.code !== "42703" || !/approved_by_name/.test(sourceColumnError.message || "")) {
            throw sourceColumnError;
          }
          sources = await db.query(
            `SELECT id, original_name, mime_type, synced_at, NULL::text AS approved_by_name
             FROM admin_portal_document_sync_jobs
             WHERE linked_patient_id = $1
               AND status = 'synced'
               AND stored_name IS NOT NULL
             ORDER BY synced_at DESC NULLS LAST, id DESC`,
            [String(recordId)]
          );
        }
        sourceDocuments = sources.rows.map((row) => ({
          id: row.id,
          originalName: row.original_name,
          mimeType: row.mime_type,
          syncedAt: row.synced_at,
          approvedByName: row.approved_by_name || "",
        }));
      } catch (sourceError) {
        if (sourceError.code !== "42P01" && sourceError.code !== "42703") {
          console.warn("Clinical source document lookup failed:", sourceError.message);
        }
      }

      return res.json({
        ...detail,
        treatments,
        appointments,
        nextAppointment: patientNextAppointment,
        sourceDocuments,
      });
    } catch (error) {
      if (clinicalPatients.isMissingRelation(error)) {
        return res.status(503).json({
          message: "Clinical patient records are not available. Run npm run migrate:clinical-records.",
        });
      }
      console.error("Admin clinical record detail error:", error.message);
      return res.status(500).json({ message: "Unable to load the clinical patient record." });
    }
  });

  router.patch("/clinical-records/:id/treatments/:treatmentId", async (_req, res) => {
    return res.status(403).json({
      message: "Administrators can view treatment history only. Dentists manage clinical documentation.",
    });
  });

  router.post("/patients", async (_req, res) => {
    return res.status(403).json({
      message:
        "Administrators cannot create patient login accounts. Patients self-register and await admin approval. Dentists and staff create clinical patient records only.",
    });
  });

  router.post("/clinical-records", async (_req, res) => {
    return res.status(403).json({
      message: "Only dentists and staff can create or edit clinical patient records.",
    });
  });

  router.patch("/clinical-records/:id", async (_req, res) => {
    return res.status(403).json({
      message: "Only dentists and staff can create or edit clinical patient records.",
    });
  });

  router.delete("/clinical-records/:id", async (_req, res) => {
    return res.status(403).json({
      message: "Only dentists and staff can archive clinical patient records.",
    });
  });

  router.patch("/patients/:id", async (req, res) => {
    const patientId = stringValue(req.params.id, 120);
    if (!patientId) {
      return res.status(400).json({ message: "A valid patient ID is required." });
    }

    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = req.body?.email !== undefined ? normalizeEmail(req.body.email) : undefined;
    const phone = req.body?.phone !== undefined ? parseManageUserMobile(req.body.phone) : undefined;
    const statusInput = stringValue(req.body?.status, 40)?.toLowerCase();

    if (req.body?.email !== undefined && !email) {
      const message = emailFieldMessage(req.body.email);
      return res.status(400).json({ message, fields: { email: message } });
    }
    if (req.body?.phone !== undefined && !phone) {
      return res.status(400).json({ message: PH_MOBILE_MESSAGE });
    }
    if (statusInput && !["active", "inactive"].includes(statusInput)) {
      return res.status(400).json({ message: "Status must be active or inactive." });
    }

    const fields = [];
    const params = [];
    if (firstName) {
      params.push(firstName);
      fields.push(`first_name = $${params.length}`);
    }
    if (lastName) {
      params.push(lastName);
      fields.push(`last_name = $${params.length}`);
    }
    if (email) {
      params.push(email);
      fields.push(`email = $${params.length}`);
    }
    if (phone) {
      params.push(phone);
      fields.push(`phone = $${params.length}`);
    }
    if (statusInput) {
      params.push(statusInput === "inactive" ? "Inactive" : "Active");
      fields.push(`status = $${params.length}`);
    }

    if (!fields.length) {
      return res.status(400).json({ message: "Provide at least one patient field to update." });
    }

    params.push(patientId);
    try {
      const result = await db.query(
        `UPDATE users
         SET ${fields.join(", ")}
         WHERE id::text = $${params.length}
           AND LOWER(role) = 'patient'
           AND COALESCE(is_archived, FALSE) = FALSE
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
        params
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Patient record not found." });
      }
      return res.json({ patient: mapAccount(result.rows[0]) });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already in use.",
        });
      }
      console.error("Admin patient update error:", error.message);
      return res.status(500).json({ message: "Unable to update the patient account." });
    }
  });

  router.get("/patients/:id", async (req, res) => {
    const patientId = stringValue(req.params.id, 120);
    if (!patientId) {
      return res.status(400).json({ message: "A valid patient ID is required." });
    }

    try {
      const [patientResult, profileResult, appointmentResult] = await Promise.all([
        db.query(
          `SELECT
             id, first_name, last_name, email, phone, role, status, is_verified, created_at,
             CONCAT_WS(' ', first_name, last_name) AS full_name
           FROM users
           WHERE id::text = $1
             AND LOWER(role) = 'patient'
             AND COALESCE(is_archived, FALSE) = FALSE
           LIMIT 1`,
          [patientId]
        ),
        db.query(
          `SELECT date_of_birth, gender, address, emergency_contact_name,
                  emergency_contact_relationship, emergency_contact_phone,
                  allergies, existing_conditions, current_medications, dental_concerns,
                  hmo_provider, hmo_status
           FROM patient_portal_profiles
           WHERE user_id = $1`,
          [patientId]
        ),
        db.query(
          `SELECT id, service_name, dentist_name, appointment_date, appointment_time,
                  clinic_location, status, notes, estimated_cost, created_at, user_id, dentist_id
           FROM patient_portal_appointments
           WHERE user_id = $1
           ORDER BY appointment_date DESC, appointment_time DESC
           LIMIT 30`,
          [patientId]
        ),
      ]);

      if (!patientResult.rows.length) {
        return res.status(404).json({ message: "Patient record not found." });
      }

      const profile = profileResult.rows[0] || null;
      const patient = mapAccount(patientResult.rows[0]);
      await overlayPatientPasswordStatus(db, [patient]);
      return res.json({
        patient: {
          ...patient,
          profile: profile
            ? {
                dateOfBirth: patientData.calendarDate(profile.date_of_birth) || null,
                gender: patientData.normalizeSex(profile.gender) || profile.gender || "",
                address: profile.address,
                emergencyContactName: profile.emergency_contact_name,
                emergencyContactRelationship: profile.emergency_contact_relationship,
                emergencyContactPhone: profile.emergency_contact_phone,
                allergies: profile.allergies,
                existingConditions: profile.existing_conditions,
                currentMedications: profile.current_medications,
                notes: profile.dental_concerns,
                hmoProvider: profile.hmo_provider,
                hmoStatus: profile.hmo_status,
              }
            : null,
          appointments: appointmentResult.rows.map(mapAppointment),
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res, "Patient portal");
      }
      console.error("Admin patient detail error:", error.message);
      return res.status(500).json({ message: "Unable to load the patient record." });
    }
  });

  router.post("/staff", async (req, res) => {
    const { fields, firstName, lastName, email, phone, password } = accountFieldErrors(req.body);
    const position = stringValue(req.body?.position, 120) || "";

    if (Object.keys(fields).length) {
      return rejectAccountFields(res, fields);
    }

    const client = await db.connect();
    let transactionOpen = false;
    let staff;
    let usedRandomPassword = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const existing = await client.query(
        "SELECT id FROM users WHERE LOWER(email) = $1 OR phone = $2 LIMIT 1",
        [email, phone]
      );
      if (existing.rows.length) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "That email address or phone number is already registered.",
        });
      }

      const plainPassword = password || crypto.randomBytes(32).toString("base64url");
      usedRandomPassword = !password;
      const passwordHash = await bcrypt.hash(plainPassword, 12);
      const userResult = await client.query(
        `INSERT INTO users (
           first_name, last_name, email, phone, password_hash, role, is_verified, status
         ) VALUES ($1, $2, $3, $4, $5, 'staff', TRUE, 'Active')
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
        [firstName, lastName, email, phone, passwordHash]
      );
      staff = userResult.rows[0];

      const operationalRole = position || stringValue(req.body?.operationalRole, 120) || "Clinic Staff";
      await client.query("SAVEPOINT staff_profile");
      try {
        await client.query(
          `INSERT INTO admin_portal_staff_profiles (user_id, operational_role)
           VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET
             operational_role = EXCLUDED.operational_role,
             updated_at = CURRENT_TIMESTAMP`,
          [String(staff.id), operationalRole]
        );
        await client.query("RELEASE SAVEPOINT staff_profile");
      } catch (profileError) {
        await client.query("ROLLBACK TO SAVEPOINT staff_profile");
        await client.query("RELEASE SAVEPOINT staff_profile");
        if (!isMissingRelation(profileError)) {
          throw profileError;
        }
      }

      await clinicBranches.replacePersonnelAssignments(client, {
        userId: staff.id,
        role: "staff",
        branchIds: clinicBranches.readRequestedBranchIds(req.body, "staff"),
      });

      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already registered.",
        });
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error("Admin staff create error:", error.message);
      return res.status(500).json({ message: "Unable to create the staff account." });
    } finally {
      client.release();
    }

    let invitationSent = false;
    if (usedRandomPassword && passwordResetService) {
      try {
        await passwordResetService.issuePasswordReset({
          ...staff,
          role: "staff",
          first_name: staff.first_name,
          last_name: staff.last_name,
        });
        invitationSent = true;
      } catch (error) {
        console.warn("Staff invitation email was not sent:", error.message);
      }
    }

    if (typeof notifyAdmin === "function") {
      try {
        await notifyAdmin({
          type: "staff",
          title: "Staff account created",
          body: `${firstName} ${lastName} was added as staff.`,
          entityType: "staff",
          entityId: staff.id,
        });
      } catch (error) {
        console.warn("Admin staff notification was not created:", error.message);
      }
    }

    return res.status(201).json({
      message: invitationSent
        ? "Staff account created and a secure setup link was sent."
        : "Staff account created successfully.",
      staff: mapAccount(staff, { position }),
      invitationSent,
    });
  });

  router.patch("/staff/:id", async (req, res) => {
    const staffId = stringValue(req.params.id, 120);
    if (!staffId) {
      return res.status(400).json({ message: "A valid staff ID is required." });
    }

    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = req.body?.email !== undefined ? normalizeEmail(req.body.email) : undefined;
    const phone = req.body?.phone !== undefined ? parseManageUserMobile(req.body.phone) : undefined;
    const statusInput = stringValue(req.body?.status, 40)?.toLowerCase();
    const position = stringValue(req.body?.position, 120);

    if (req.body?.email !== undefined && !email) {
      const message = emailFieldMessage(req.body.email);
      return res.status(400).json({ message, fields: { email: message } });
    }
    if (req.body?.phone !== undefined && !phone) {
      return res.status(400).json({ message: PH_MOBILE_MESSAGE });
    }
    if (statusInput && !["active", "inactive"].includes(statusInput)) {
      return res.status(400).json({ message: "Status must be active or inactive." });
    }

    const fields = [];
    const params = [];
    if (firstName) {
      params.push(firstName);
      fields.push(`first_name = $${params.length}`);
    }
    if (lastName) {
      params.push(lastName);
      fields.push(`last_name = $${params.length}`);
    }
    if (email) {
      params.push(email);
      fields.push(`email = $${params.length}`);
    }
    if (phone) {
      params.push(phone);
      fields.push(`phone = $${params.length}`);
    }
    if (statusInput) {
      params.push(statusInput === "inactive" ? "Inactive" : "Active");
      fields.push(`status = $${params.length}`);
    }

    const staffBranchChange = clinicBranches.assignmentRequested(req.body);
    if (!fields.length && position === null && !staffBranchChange) {
      return res.status(400).json({ message: "Provide at least one staff field to update." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      let staff;
      if (fields.length) {
        params.push(staffId);
        const result = await client.query(
          `UPDATE users
           SET ${fields.join(", ")}
           WHERE id::text = $${params.length}
             AND LOWER(role) = 'staff'
             AND COALESCE(is_archived, FALSE) = FALSE
           RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
          params
        );
        if (!result.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({ message: "Staff record not found." });
        }
        staff = result.rows[0];
      } else {
        const result = await client.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, created_at
           FROM users
           WHERE id::text = $1
             AND LOWER(role) = 'staff'
             AND COALESCE(is_archived, FALSE) = FALSE
           LIMIT 1`,
          [staffId]
        );
        if (!result.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({ message: "Staff record not found." });
        }
        staff = result.rows[0];
      }

      if (staffBranchChange) {
        await clinicBranches.replacePersonnelAssignments(client, {
          userId: staff.id,
          role: "staff",
          branchIds: clinicBranches.readRequestedBranchIds(req.body, "staff"),
        });
      }
      await client.query("COMMIT");
      transactionOpen = false;
      const [withBranches] = await clinicBranches.attachAssignments(db, [mapAccount(staff, { position: position || "" })]);
      return res.json({ staff: withBranches });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(() => {});
        transactionOpen = false;
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already in use.",
        });
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      console.error("Admin staff update error:", error.message);
      return res.status(500).json({ message: "Unable to update the staff account." });
    } finally {
      client.release();
    }
  });

  router.post("/dentists", async (req, res) => {
    const { fields, firstName, lastName, email, phone, password } = accountFieldErrors(req.body);
    const specialization = stringValue(req.body?.specialization, 180) || "";
    const scheduleNotes = stringValue(req.body?.scheduleNotes, 2000) || "";
    const catalogDentistId = stringValue(req.body?.catalogDentistId, 80) || null;
    const licenseNumber = stringValue(req.body?.licenseNumber, 80) || "";
    const licenseVerified = Boolean(req.body?.licenseVerified);

    if (Object.keys(fields).length) {
      return rejectAccountFields(res, fields);
    }
    if (licenseVerified && !licenseNumber) {
      return res.status(400).json({
        message: "Enter this dentist's own license number before marking it verified. Do not use another dentist's number.",
        fields: {
          licenseNumber: "Enter this dentist's own license number before marking it verified. Do not use another dentist's number.",
        },
      });
    }

    const client = await db.connect();
    let transactionOpen = false;
    let dentist;
    let usedRandomPassword = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const existing = await client.query(
        "SELECT id FROM users WHERE LOWER(email) = $1 OR phone = $2 LIMIT 1",
        [email, phone]
      );
      if (existing.rows.length) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "That email address or phone number is already registered.",
        });
      }

      const plainPassword = password || crypto.randomBytes(32).toString("base64url");
      usedRandomPassword = !password;
      const passwordHash = await bcrypt.hash(plainPassword, 12);
      const userResult = await client.query(
        `INSERT INTO users (
           first_name, last_name, email, phone, password_hash, role, is_verified, status
         ) VALUES ($1, $2, $3, $4, $5, 'dentist', TRUE, 'Active')
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
        [firstName, lastName, email, phone, passwordHash]
      );
      dentist = userResult.rows[0];

      await client.query("SAVEPOINT dentist_profile");
      try {
        await client.query(
          `INSERT INTO admin_portal_dentist_profiles (
             user_id, specialization, schedule_notes, catalog_dentist_id, license_number, license_verified
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            String(dentist.id),
            specialization || null,
            scheduleNotes || null,
            catalogDentistId,
            licenseNumber || null,
            licenseVerified,
          ]
        );
        await client.query("RELEASE SAVEPOINT dentist_profile");
      } catch (profileError) {
        await client.query("ROLLBACK TO SAVEPOINT dentist_profile");
        if (profileError.code !== "42703") throw profileError;
        await client.query(
          `INSERT INTO admin_portal_dentist_profiles (
             user_id, specialization, schedule_notes, catalog_dentist_id
           ) VALUES ($1, $2, $3, $4)`,
          [String(dentist.id), specialization || null, scheduleNotes || null, catalogDentistId]
        );
        await client.query("RELEASE SAVEPOINT dentist_profile");
      }

      if (req.body?.canApproveCrossBranchAccess === true) {
        await client.query("SAVEPOINT approve_flag_create");
        try {
          await client.query(
            `UPDATE admin_portal_dentist_profiles
             SET can_approve_cross_branch_access = TRUE
             WHERE user_id = $1`,
            [String(dentist.id)]
          );
          await client.query("RELEASE SAVEPOINT approve_flag_create");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT approve_flag_create");
          if (error.code !== "42703") throw error;
        }
      }

      await clinicBranches.replacePersonnelAssignments(client, {
        userId: dentist.id,
        role: "dentist",
        branchIds: clinicBranches.readRequestedBranchIds(req.body, "dentist"),
      });

      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already registered.",
        });
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist create error:", error.message);
      return res.status(500).json({ message: "Unable to create the dentist account." });
    } finally {
      client.release();
    }

    let invitationSent = false;
    if (usedRandomPassword && passwordResetService) {
      try {
        await passwordResetService.issuePasswordReset({
          ...dentist,
          role: "dentist",
          first_name: dentist.first_name,
          last_name: dentist.last_name,
        });
        invitationSent = true;
      } catch (error) {
        console.warn("Dentist invitation email was not sent:", error.message);
      }
    }

    return res.status(201).json({
      message: invitationSent
        ? "Dentist account created and a secure setup link was sent."
        : "Dentist account created successfully.",
      dentist: mapAccount(dentist, { specialization, scheduleNotes, catalogDentistId }),
      invitationSent,
    });
  });

  router.patch("/dentists/:id", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }

    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = req.body?.email !== undefined ? normalizeEmail(req.body.email) : undefined;
    const phone = req.body?.phone !== undefined ? parseManageUserMobile(req.body.phone) : undefined;
    const statusInput = stringValue(req.body?.status, 40)?.toLowerCase();
    const specializationProvided = Object.prototype.hasOwnProperty.call(
      req.body || {},
      "specialization"
    );
    const scheduleNotesProvided = Object.prototype.hasOwnProperty.call(
      req.body || {},
      "scheduleNotes"
    );
    const specialization = specializationProvided
      ? stringValue(req.body.specialization, 180) || ""
      : undefined;
    const scheduleNotes = scheduleNotesProvided
      ? stringValue(req.body.scheduleNotes, 2000) || ""
      : undefined;
    const licenseProvided = Object.prototype.hasOwnProperty.call(req.body || {}, "licenseNumber");
    const verifiedProvided = Object.prototype.hasOwnProperty.call(req.body || {}, "licenseVerified");
    const licenseNumber = licenseProvided ? stringValue(req.body.licenseNumber, 80) || "" : undefined;

    if (req.body?.email !== undefined && !email) {
      const message = emailFieldMessage(req.body.email);
      return res.status(400).json({ message, fields: { email: message } });
    }
    if (req.body?.phone !== undefined && !phone) {
      return res.status(400).json({ message: PH_MOBILE_MESSAGE });
    }
    if (statusInput && !["active", "inactive"].includes(statusInput)) {
      return res.status(400).json({ message: "Status must be active or inactive." });
    }

    const fields = [];
    const params = [];
    if (firstName) {
      params.push(firstName);
      fields.push(`first_name = $${params.length}`);
    }
    if (lastName) {
      params.push(lastName);
      fields.push(`last_name = $${params.length}`);
    }
    if (email) {
      params.push(email);
      fields.push(`email = $${params.length}`);
    }
    if (phone) {
      params.push(phone);
      fields.push(`phone = $${params.length}`);
    }
    if (statusInput) {
      params.push(statusInput === "inactive" ? "Inactive" : "Active");
      fields.push(`status = $${params.length}`);
    }

    const dentistBranchChange = clinicBranches.assignmentRequested(req.body);
    const approveFlagProvided = Object.prototype.hasOwnProperty.call(req.body || {}, "canApproveCrossBranchAccess");
    const authorizationReplacement = recordAccess.readAuthorizationReplacement(req.body || {});
    if (!fields.length && !specializationProvided && !scheduleNotesProvided && !licenseProvided && !verifiedProvided && !dentistBranchChange && !approveFlagProvided && !authorizationReplacement) {
      return res.status(400).json({ message: "Provide at least one dentist field to update." });
    }
    await ensureLicenseVerifiedColumn();

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      let dentist;
      if (fields.length) {
        params.push(dentistId);
        const result = await client.query(
          `UPDATE users
           SET ${fields.join(", ")}
           WHERE id::text = $${params.length}
             AND LOWER(role) = 'dentist'
             AND COALESCE(is_archived, FALSE) = FALSE
           RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
          params
        );
        if (!result.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({ message: "Dentist record not found." });
        }
        dentist = result.rows[0];
      } else {
        const result = await client.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, created_at
           FROM users
           WHERE id::text = $1
             AND LOWER(role) = 'dentist'
             AND COALESCE(is_archived, FALSE) = FALSE
           LIMIT 1`,
          [dentistId]
        );
        if (!result.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(404).json({ message: "Dentist record not found." });
        }
        dentist = result.rows[0];
      }

      if (specializationProvided || scheduleNotesProvided || licenseProvided || verifiedProvided) {
        const currentProfile = await client.query(
          `SELECT license_number, license_verified
           FROM admin_portal_dentist_profiles
           WHERE user_id = $1`,
          [String(dentist.id)]
        );
        const previousLicense = currentProfile.rows[0]?.license_number || "";
        const nextLicense = licenseProvided ? licenseNumber : previousLicense;
        let nextVerified = currentProfile.rows[0]?.license_verified === true;
        if (licenseProvided && nextLicense !== previousLicense) {
          nextVerified = false;
        }
        if (verifiedProvided) {
          nextVerified = Boolean(req.body.licenseVerified);
        }
        if (nextVerified && !String(nextLicense || "").trim()) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(400).json({
            message:
              "Enter this dentist's own license number before marking it verified. Do not use another dentist's number.",
          });
        }
        await client.query(
          `INSERT INTO admin_portal_dentist_profiles (
             user_id, specialization, schedule_notes, license_number, license_verified
           ) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (user_id) DO UPDATE SET
             specialization = COALESCE($2, admin_portal_dentist_profiles.specialization),
             schedule_notes = COALESCE($3, admin_portal_dentist_profiles.schedule_notes),
             license_number = EXCLUDED.license_number,
             license_verified = EXCLUDED.license_verified,
             updated_at = CURRENT_TIMESTAMP`,
          [
            String(dentist.id),
            specializationProvided ? specialization || null : null,
            scheduleNotesProvided ? scheduleNotes || null : null,
            nextLicense || null,
            nextVerified,
          ]
        );
      }

      const profileResult = await client.query(
        `SELECT specialization, schedule_notes, license_number, license_verified
         FROM admin_portal_dentist_profiles
         WHERE user_id = $1`,
        [String(dentist.id)]
      );

      let credentialWasConfigured = false;
      if (authorizationReplacement) {
        const previousAuthorization = await recordAccess.loadDentistAuthorization(db, dentist.id);
        credentialWasConfigured = previousAuthorization.credentialConfigured === true;
        await recordAccess.setAuthorizationCredential(db, req.user, dentist.id, authorizationReplacement, {
          queryable: client,
          skipAudit: true,
        });
      }

      if (Object.prototype.hasOwnProperty.call(req.body || {}, "canApproveCrossBranchAccess")) {
        await client.query("SAVEPOINT approve_flag");
        try {
          await client.query(
            `UPDATE admin_portal_dentist_profiles
             SET can_approve_cross_branch_access = $2
             WHERE user_id = $1`,
            [String(dentist.id), req.body.canApproveCrossBranchAccess === true]
          );
          await client.query("RELEASE SAVEPOINT approve_flag");
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT approve_flag");
          if (error.code !== "42703") throw error;
        }
      }

      if (dentistBranchChange) {
        await clinicBranches.replacePersonnelAssignments(client, {
          userId: dentist.id,
          role: "dentist",
          branchIds: clinicBranches.readRequestedBranchIds(req.body, "dentist"),
        });
      }

      await client.query("COMMIT");
      transactionOpen = false;

      if (authorizationReplacement) {
        await writeAdminAudit(db, {
          actorId: req.user?.id,
          actorName: `${req.user?.first_name || req.user?.firstName || ""} ${req.user?.last_name || req.user?.lastName || ""}`.trim() || null,
          actorRole: req.user?.role || "admin",
          action: credentialWasConfigured ? "record_access_credential_reset" : "record_access_credential_set",
          targetType: "dentist",
          targetId: String(dentist.id),
          targetLabel: `${dentist.first_name || ""} ${dentist.last_name || ""}`.trim() || null,
          detail: credentialWasConfigured
            ? "Authorization credential replaced. Permission preserved."
            : "Authorization credential configured. Cross-branch approval permission enabled.",
        });
      }

      const authorization = await recordAccess.loadDentistAuthorization(db, dentist.id);
      const [withBranches] = await clinicBranches.attachAssignments(db, [
        mapAccount(dentist, {
          specialization: profileResult.rows[0]?.specialization || "",
          scheduleNotes: profileResult.rows[0]?.schedule_notes || "",
          licenseNumber: profileResult.rows[0]?.license_number || "",
          licenseVerified: profileResult.rows[0]?.license_verified === true,
          ...authorization,
        }),
      ]);
      return res.json({ dentist: withBranches });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already in use.",
        });
      }
      if (error.status) {
        return res.status(error.status).json({ message: error.message, code: error.code || undefined });
      }
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist update error:", error.message);
      return res.status(500).json({ message: "Unable to update the dentist account." });
    } finally {
      client.release();
    }
  });

  router.get("/dentists/:id/authorization-credential", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }
    noStoreCredential(res);
    try {
      await recordAccess.assertActiveDentist(db, dentistId);
      const authorization = await recordAccess.loadDentistAuthorization(db, dentistId);
      return res.json({
        dentist: { id: dentistId, ...authorization },
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error.code === "42703" || isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist authorization credential status error:", error.message);
      return res.status(500).json({ message: "Unable to load the authorization credential status." });
    }
  });

  router.put("/dentists/:id/authorization-credential", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }
    try {
      const authorization = await recordAccess.setAuthorizationCredential(db, req.user, dentistId, {
        password: req.body?.password,
        confirmPassword: req.body?.confirmPassword,
      });
      return res.json({
        message: authorization.credentialConfigured ? "Credential configured." : "Authorization credential saved.",
        dentist: { id: dentistId, ...authorization },
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message, code: error.code });
      }
      if (error.code === "42703" || isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist authorization credential error:", error.message);
      return res.status(500).json({ message: "Unable to save the authorization credential." });
    }
  });

  function noStoreCredential(res) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }

  router.post("/dentists/:id/authorization-credential/verify-view", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }
    noStoreCredential(res);
    try {
      const verification = await recordAccess.verifyAdminForCredentialReveal(
        db,
        req.admin,
        dentistId,
        req.body?.adminPassword,
        req
      );
      return res.json(verification);
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error.code === "42703" || isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist credential verify error:", error.message);
      return res.status(500).json({ message: "Unable to verify administrator access." });
    }
  });

  router.post("/dentists/:id/authorization-credential/reveal", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }
    noStoreCredential(res);
    try {
      const revealed = await recordAccess.revealAuthorizationCredential(
        db,
        req.admin,
        dentistId,
        req.body?.verificationToken,
        req
      );
      return res.json(revealed);
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error.code === "42703" || isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist credential reveal error:", error.message);
      return res.status(500).json({ message: "Unable to reveal the authorization credential." });
    }
  });

  router.delete("/dentists/:id/authorization-credential", async (req, res) => {
    const dentistId = stringValue(req.params.id, 120);
    if (!dentistId) {
      return res.status(400).json({ message: "A valid dentist ID is required." });
    }
    try {
      const authorization = await recordAccess.revokeAuthorizationCredential(db, req.user, dentistId);
      return res.json({
        message: "Authorization revoked.",
        dentist: { id: dentistId, ...authorization },
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ message: error.message });
      }
      if (error.code === "42703" || isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin dentist authorization revoke error:", error.message);
      return res.status(500).json({ message: "Unable to revoke the authorization credential." });
    }
  });

  router.get("/accounts", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    const roleFilter = stringValue(req.query.role, 40)?.toLowerCase();
    const { page, limit, offset } = parsePagination(req.query);
    const params = [];
    const clauses = ["COALESCE(account.is_archived, FALSE) = FALSE"];

    if (roleFilter) {
      if (!ACCOUNT_ROLES.has(roleFilter)) {
        return res.status(400).json({
          message: "Role filter must be admin, dentist, staff, or patient.",
        });
      }
      params.push(roleFilter);
      clauses.push(`LOWER(account.role) = $${params.length}`);
    } else {
      clauses.push("LOWER(account.role) IN ('admin', 'dentist', 'staff', 'patient')");
    }

    const statusClause = statusFilterClause("account", req.query.status, params);
    if (statusClause) {
      clauses.push(statusClause);
    }

    const searchSql = searchClause("account", search, params);
    if (searchSql) {
      clauses.push(searchSql);
    }

    const whereSql = clauses.join(" AND ");
    try {
      const countResult = await db.query(
        `SELECT COUNT(*) AS count FROM users AS account WHERE ${whereSql}`,
        params
      );
      const listParams = [...params, limit, offset];
      const result = await db.query(
        `SELECT
           account.id,
           account.first_name,
           account.last_name,
           account.email,
           account.phone,
           account.role,
           account.status,
           account.is_verified,
           account.created_at,
           CONCAT_WS(' ', account.first_name, account.last_name) AS full_name
         FROM users AS account
         WHERE ${whereSql}
         ORDER BY account.role ASC, account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );

      return res.json({
        page,
        limit,
        total: count(countResult.rows[0]),
        accounts: result.rows.map((row) => mapAccount(row)),
      });
    } catch (error) {
      console.error("Admin accounts list error:", error.message);
      return res.status(500).json({ message: "Unable to load accounts." });
    }
  });

  router.patch("/accounts/:id/status", async (req, res) => {
    const accountId = stringValue(req.params.id, 120);
    const statusInput = stringValue(req.body?.status, 40)?.toLowerCase();

    if (!accountId) {
      return res.status(400).json({ message: "A valid account ID is required." });
    }
    if (!["active", "inactive"].includes(statusInput)) {
      return res.status(400).json({ message: "Status must be active or inactive." });
    }
    if (String(req.admin.id) === String(accountId) && statusInput === "inactive") {
      return res.status(403).json({
        message: "You cannot deactivate the currently logged-in administrator account.",
      });
    }

    const nextStatus = statusInput === "inactive" ? "Inactive" : "Active";
    try {
      if (statusInput === "inactive") {
        const target = await db.query(
          `SELECT id, role
           FROM users
           WHERE id::text = $1
             AND COALESCE(is_archived, FALSE) = FALSE
           LIMIT 1`,
          [accountId]
        );
        if (!target.rows.length) {
          return res.status(404).json({ message: "Account not found." });
        }
        if (String(target.rows[0].role || "").toLowerCase() === "admin") {
          const activeAdmins = await countActiveAdmins(db);
          if (activeAdmins <= 1) {
            return res.status(409).json({
              message: "Cannot deactivate the last remaining active administrator.",
            });
          }
        }
      }

      const result = await db.query(
        `UPDATE users
         SET status = $1
         WHERE id::text = $2
           AND COALESCE(is_archived, FALSE) = FALSE
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
        [nextStatus, accountId]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Account not found." });
      }
      await writeAdminAudit(db, {
        actorId: req.admin.id,
        actorName: `${req.admin.first_name || ""} ${req.admin.last_name || ""}`.trim(),
        actorRole: "admin",
        action: "update_account_status",
        targetType: "account",
        targetId: accountId,
        targetLabel: result.rows[0].email,
        result: "success",
        detail: `Status set to ${nextStatus}.`,
      });
      return res.json({ account: mapAccount(result.rows[0]) });
    } catch (error) {
      console.error("Admin account status error:", error.message);
      return res.status(500).json({ message: "Unable to update account status." });
    }
  });

  router.delete("/accounts/:id", async (req, res) => {
    const accountId = stringValue(req.params.id, 120);
    if (!accountId) {
      return res.status(400).json({ message: "A valid account ID is required." });
    }
    if (String(req.admin.id) === String(accountId)) {
      return res.status(403).json({
        message: "You cannot delete the currently logged-in administrator account.",
      });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const targetResult = await client.query(
        `SELECT id, role, status, is_verified, is_archived
         FROM users
         WHERE id::text = $1
         FOR UPDATE`,
        [accountId]
      );
      const target = targetResult.rows[0];
      if (!target || target.is_archived) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Account not found." });
      }

      const isActiveAdmin =
        String(target.role || "").toLowerCase() === "admin" &&
        Boolean(target.is_verified) &&
        !["inactive", "disabled", "suspended"].includes(
          String(target.status || "active").toLowerCase()
        );

      if (isActiveAdmin) {
        const activeAdmins = await countActiveAdmins(client);
        if (activeAdmins <= 1) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(409).json({
            message: "Cannot delete the last remaining active administrator.",
          });
        }
      }

      const result = await client.query(
        `UPDATE users
         SET is_archived = TRUE,
             archived_at = CURRENT_TIMESTAMP,
             archived_by = $2
         WHERE id::text = $1
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at, archived_at, archived_by`,
        [accountId, String(req.admin.id)]
      );

      await client.query("COMMIT");
      transactionOpen = false;
      await writeAdminAudit(db, {
        actorId: req.admin.id,
        actorName: `${req.admin.first_name || ""} ${req.admin.last_name || ""}`.trim(),
        actorRole: "admin",
        action: "archive_account",
        targetType: "account",
        targetId: accountId,
        targetLabel: result.rows[0].email,
        result: "success",
      });
      return res.json({
        message: "Account archived successfully.",
        account: mapAccount(result.rows[0]),
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      console.error("Admin account delete error:", error.message);
      return res.status(500).json({ message: "Unable to delete the account." });
    } finally {
      client.release();
    }
  });

  router.get("/appointments", async (req, res) => {
    const search = stringValue(req.query.search, 100);
    const date = stringValue(req.query.date, 10);
    const status = stringValue(req.query.status, 40)?.toLowerCase();
    const metric = stringValue(req.query.metric, 40)?.toLowerCase();
    const { page, limit, offset } = parsePagination(req.query);
    const params = [];
    const clauses = ["1=1"];
    let joinQueue = false;

    if (date && !isIsoDate(date)) {
      return res.status(400).json({ message: "Provide a valid appointment date (YYYY-MM-DD)." });
    }

    const branchFilter = stringValue(req.query.branchId, 40);
    if (metric) {
      try {
        const filter = dashboardOps.buildAdminAppointmentMetricFilter(metric, {
          date: date || undefined,
          branchId: branchFilter || undefined,
        });
        joinQueue = filter.joinQueue;
        if (filter.sql && filter.sql !== "TRUE") clauses.push(filter.sql);
        params.push(...filter.params);
      } catch (error) {
        if (error.status === 400) {
          return res.status(400).json({ message: error.message });
        }
        throw error;
      }
    } else {
      if (date) {
        params.push(date);
        clauses.push(`appointment.appointment_date = $${params.length}`);
      }
      if (status) {
        params.push(status);
        clauses.push(`LOWER(appointment.status) = $${params.length}`);
      }
      if (branchFilter) {
        params.push(branchFilter);
        clauses.push(`appointment.branch_id::text = $${params.length}`);
      }
    }
    const review = stringValue(req.query.review, 40);
    if (review === "inactive-branch") {
      clauses.push(`appointment.appointment_date >= CURRENT_DATE`);
      clauses.push(`appointment.status IN ('pending', 'confirmed', 'checked_in')`);
      clauses.push(`branch.status = 'inactive'`);
    }
    if (review === "missing-time") {
      clauses.push(`appointment.appointment_date >= CURRENT_DATE`);
      clauses.push(`appointment.status IN ('pending', 'confirmed', 'checked_in')`);
      clauses.push(`appointment.appointment_time IS NULL`);
    }
    if (search) {
      params.push(`%${search}%`);
      clauses.push(
        `(CONCAT_WS(' ', patient.first_name, patient.last_name) ILIKE $${params.length}
          OR appointment.service_name ILIKE $${params.length}
          OR appointment.dentist_name ILIKE $${params.length}
          OR patient.email ILIKE $${params.length}
          OR patient.phone ILIKE $${params.length}
          OR COALESCE(branch.name, '') ILIKE $${params.length})`
      );
    }

    const whereSql = clauses.join(" AND ");
    try {
      const countResult = await db.query(
        `SELECT COUNT(*) AS count
         FROM patient_portal_appointments AS appointment
         JOIN users AS patient ON patient.id::text = appointment.user_id
         LEFT JOIN clinic_branches AS branch ON branch.id = appointment.branch_id
         ${joinQueue ? "JOIN patient_portal_queue_entries AS queue ON queue.appointment_id = appointment.id" : ""}
         WHERE ${whereSql}`,
        params
      );
      const listParams = [...params, limit, offset];
      const result = await db.query(
        `SELECT
           appointment.*,
           CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
           patient.email AS patient_email,
           patient.phone AS patient_phone,
           branch.name AS branch_name,
           branch.status AS branch_status
           ${joinQueue ? ", queue.status AS queue_status, queue.token AS queue_token, queue.id AS queue_entry_id" : ""}
         FROM patient_portal_appointments AS appointment
         JOIN users AS patient ON patient.id::text = appointment.user_id
         LEFT JOIN clinic_branches AS branch ON branch.id = appointment.branch_id
         ${joinQueue ? "JOIN patient_portal_queue_entries AS queue ON queue.appointment_id = appointment.id" : ""}
         WHERE ${whereSql}
         ORDER BY appointment.appointment_date DESC, appointment.appointment_time DESC NULLS LAST
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );

      return res.json({
        page,
        limit,
        metric: metric || null,
        date: date || null,
        branchId: branchFilter || null,
        total: count(countResult.rows[0]),
        appointments: result.rows.map((row) => ({
          ...mapAppointment(row),
          queueStatus: row.queue_status || null,
          queueNumber: row.queue_token || null,
          queueEntryId: row.queue_entry_id || null,
          hmoVerificationStatus: row.hmo_verification_status || null,
          coverageType: row.coverage_type || null,
        })),
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res, "Patient portal");
      }
      console.error("Admin appointments list error:", error.message);
      return res.status(500).json({ message: "Unable to load appointments." });
    }
  });

  router.patch("/appointments/:id", async (req, res) => {
    const appointmentId = numericId(req.params.id);
    const action = stringValue(req.body?.action, 40)?.toLowerCase();

    if (!appointmentId || !APPOINTMENT_ACTIONS.has(action)) {
      return res.status(400).json({ message: "Choose a valid appointment action." });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const currentResult = await client.query(
        `SELECT *
         FROM patient_portal_appointments
         WHERE id = $1
         FOR UPDATE`,
        [appointmentId]
      );
      const current = currentResult.rows[0];
      if (!current) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Appointment not found." });
      }

      let nextStatus = current.status;
      let nextDate = current.appointment_date;
      let nextTime = current.appointment_time;
      let patientTitle = "Appointment updated";
      let patientBody = "";

      if (action === "approve") {
        nextStatus = "confirmed";
        patientTitle = "Appointment confirmed";
        patientBody = `Your ${current.service_name} appointment is confirmed for ${current.appointment_date} at ${String(current.appointment_time).slice(0, 5)}.`;
      } else if (action === "deny" || action === "cancel") {
        nextStatus = "cancelled";
        patientTitle = action === "deny" ? "Appointment request declined" : "Appointment cancelled";
        patientBody =
          action === "deny"
            ? "Your appointment request could not be approved. Please choose another available time."
            : "Your appointment has been cancelled. Contact the clinic if you need assistance.";
      } else if (action === "complete") {
        nextStatus = "completed";
        patientTitle = "Visit completed";
        patientBody = "Your visit has been marked as completed. Thank you for visiting Amethyst Dental.";
      } else if (action === "no_show") {
        nextStatus = "no_show";
        patientTitle = "Appointment marked as no-show";
        patientBody =
          "Your appointment was marked as a no-show. Please contact the clinic if this is incorrect.";
      } else {
        const requestedDate = stringValue(req.body?.appointmentDate, 10);
        const requestedTime = stringValue(req.body?.appointmentTime, 5);
        if (!isTodayOrLater(requestedDate) || !isTime(requestedTime)) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(400).json({
            message: "Choose a valid appointment date and time for the reschedule.",
          });
        }

        const conflict = await client.query(
          `SELECT id
           FROM patient_portal_appointments
           WHERE dentist_id = $1
             AND appointment_date = $2
             AND appointment_time = $3
             AND id <> $4
             AND status NOT IN ('cancelled', 'no_show')
           LIMIT 1`,
          [current.dentist_id, requestedDate, requestedTime, appointmentId]
        );
        if (conflict.rows.length) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(409).json({
            message: "That dentist already has an active appointment at the selected time.",
          });
        }

        nextStatus = "confirmed";
        nextDate = requestedDate;
        nextTime = requestedTime;
        patientTitle = "Appointment rescheduled";
        patientBody = `Your ${current.service_name} appointment is now scheduled for ${requestedDate} at ${requestedTime}.`;
      }

      const result = await client.query(
        `UPDATE patient_portal_appointments
         SET status = $1,
             appointment_date = $2,
             appointment_time = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4
         RETURNING *`,
        [nextStatus, nextDate, nextTime, appointmentId]
      );

      await notifyPatient(client, {
        userId: current.user_id,
        type: "appointment",
        title: patientTitle,
        body: patientBody,
        entityType: "appointment",
        entityId: appointmentId,
      });

      await client.query("COMMIT");
      transactionOpen = false;

      if (clinicSms?.notifyAppointmentSms) {
        clinicSms
          .notifyAppointmentSms({
            userId: current.user_id,
            appointment: result.rows[0],
            action,
            actorRole: "admin",
            actorId: req.admin?.id,
          })
          .catch((smsError) => console.warn("Admin appointment SMS failed:", smsError.message));
      }

      const patientResult = await db.query(
        `SELECT
           CONCAT_WS(' ', first_name, last_name) AS patient_name,
           email AS patient_email,
           phone AS patient_phone
         FROM users
         WHERE id::text = $1
         LIMIT 1`,
        [String(current.user_id)]
      );

      return res.json({
        appointment: mapAppointment({
          ...result.rows[0],
          patient_name: patientResult.rows[0]?.patient_name,
          patient_email: patientResult.rows[0]?.patient_email,
          patient_phone: patientResult.rows[0]?.patient_phone,
        }),
        smsQueued: Boolean(clinicSms?.notifyAppointmentSms),
      });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That dentist already has an active appointment at the selected time.",
        });
      }
      if (isMissingRelation(error)) {
        return migrationUnavailable(res, "Patient portal");
      }
      console.error("Admin appointment update error:", error.message);
      return res.status(500).json({ message: "Unable to update the appointment." });
    } finally {
      client.release();
    }
  });

  async function readAnalyticsQuery(req, res) {
    const range = stringValue(req.query.range, 20)?.toLowerCase() || "month";
    if (!["today", "week", "month", "year", "custom"].includes(range)) {
      res.status(400).json({
        message: "Analytics range must be today, week, month, year, or custom.",
      });
      return null;
    }

    const customFrom = stringValue(req.query.from, 10);
    const customTo = stringValue(req.query.to, 10);
    if (range === "custom") {
      if (!isIsoDate(customFrom) || !isIsoDate(customTo) || customFrom > customTo) {
        res.status(400).json({
          message: "Custom analytics requires valid from/to dates (YYYY-MM-DD).",
        });
        return null;
      }
    }

    return { range, from: customFrom, to: customTo };
  }

  router.get("/analytics", async (req, res) => {
    const query = await readAnalyticsQuery(req, res);
    if (!query) return undefined;

    try {
      return res.json(await loadAdminAnalytics(db, query));
    } catch (error) {
      if (isMissingRelation(error) || analyticsMissingRelation(error)) {
        return migrationUnavailable(res, "Patient portal");
      }
      console.error("Admin analytics error:", error.message);
      return res.status(500).json({ message: "Unable to load analytics." });
    }
  });

  router.get("/analytics/export", async (req, res) => {
    const query = await readAnalyticsQuery(req, res);
    if (!query) return undefined;
    const format = stringValue(req.query.format, 8)?.toLowerCase();
    if (!["pdf", "xlsx"].includes(format)) {
      return res.status(400).json({ message: "Export format must be pdf or xlsx." });
    }

    try {
      const payload = await loadAdminAnalytics(db, query);
      const file = await renderAdminAnalyticsExport(payload, format);
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
      return res.send(file.buffer);
    } catch (error) {
      if (isMissingRelation(error) || analyticsMissingRelation(error)) {
        return migrationUnavailable(res, "Patient portal");
      }
      console.error("Admin analytics export error:", error.message);
      return res.status(500).json({ message: "Unable to export this analytics report." });
    }
  });

  router.get("/settings", async (_req, res) => {
    try {
      const result = await db.query(
        `SELECT setting_key, setting_value, updated_at, updated_by
         FROM admin_portal_settings
         WHERE setting_key = ANY($1::text[])`,
        [SETTINGS_KEYS]
      );

      const settings = Object.fromEntries(SETTINGS_KEYS.map((key) => [key, {}]));
      for (const row of result.rows) {
        settings[row.setting_key] = row.setting_value || {};
      }

      return res.json({ settings });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin settings read error:", error.message);
      return res.status(500).json({ message: "Unable to load settings." });
    }
  });

  router.put("/settings", async (req, res) => {
    const payload = req.body?.settings && typeof req.body.settings === "object"
      ? req.body.settings
      : req.body;
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ message: "Provide settings values to update." });
    }

    const updates = SETTINGS_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(payload, key));
    if (!updates.length) {
      return res.status(400).json({
        message: "Provide clinic, appointments, notifications, general, or sms settings.",
      });
    }

    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      for (const key of updates) {
        const value = payload[key];
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return res.status(400).json({
            message: `Settings key "${key}" must be an object.`,
          });
        }

        await client.query(
          `INSERT INTO admin_portal_settings (setting_key, setting_value, updated_at, updated_by)
           VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP, $3)
           ON CONFLICT (setting_key) DO UPDATE SET
             setting_value = EXCLUDED.setting_value,
             updated_at = CURRENT_TIMESTAMP,
             updated_by = EXCLUDED.updated_by`,
          [key, JSON.stringify(value), String(req.admin.id)]
        );
      }

      const result = await client.query(
        `SELECT setting_key, setting_value
         FROM admin_portal_settings
         WHERE setting_key = ANY($1::text[])`,
        [SETTINGS_KEYS]
      );

      await client.query("COMMIT");
      transactionOpen = false;

      const settings = Object.fromEntries(SETTINGS_KEYS.map((key) => [key, {}]));
      for (const row of result.rows) {
        settings[row.setting_key] = row.setting_value || {};
      }
      return res.json({ settings });
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
      }
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin settings write error:", error.message);
      return res.status(500).json({ message: "Unable to save settings." });
    } finally {
      client.release();
    }
  });

  router.get("/sms-logs", async (req, res) => {
    if (!clinicSms?.listSmsLogs) {
      return res.json({ logs: [] });
    }
    try {
      const logs = await clinicSms.listSmsLogs({
        limit: Number(req.query.limit) || 50,
        appointmentId: numericId(req.query.appointmentId),
        patientUserId: stringValue(req.query.patientUserId, 120),
      });
      return res.json({ logs });
    } catch (error) {
      console.error("Admin SMS logs error:", error.message);
      return res.status(500).json({ message: "Unable to load SMS history." });
    }
  });

  router.get("/security", async (_req, res) => {
    let loginActivity = [];
    let failedAttempts = 0;
    let passwordResets = 0;

    try {
      try {
        const activityResult = await db.query(
          `SELECT
             activity.id,
             activity.user_id,
             activity.event_type,
             activity.ip_address,
             activity.user_agent,
             activity.created_at,
             CONCAT_WS(' ', account.first_name, account.last_name) AS full_name,
             account.email,
             account.role
           FROM patient_portal_login_activity AS activity
           LEFT JOIN users AS account ON account.id::text = activity.user_id
           ORDER BY activity.created_at DESC
           LIMIT 50`
        );
        loginActivity = activityResult.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          fullName: row.full_name || "",
          email: row.email || "",
          role: (row.role || "").toLowerCase(),
          eventType: row.event_type,
          ipAddress: row.ip_address,
          userAgent: row.user_agent,
          createdAt: row.created_at,
        }));
      } catch (error) {
        if (!isMissingRelation(error)) {
          throw error;
        }
      }

      try {
        const failedResult = await db.query(
          `SELECT COUNT(*) AS count
           FROM patient_portal_login_activity
           WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '7 days'
             AND event_type ILIKE '%fail%'`
        );
        failedAttempts = count(failedResult.rows[0]);
      } catch (error) {
        if (!isMissingRelation(error)) {
          throw error;
        }
      }

      try {
        const resetResult = await db.query(
          `SELECT COUNT(*) AS count
           FROM password_reset_requests
           WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '7 days'`
        );
        passwordResets = count(resetResult.rows[0]);
      } catch (error) {
        if (!isMissingRelation(error)) {
          throw error;
        }
      }

      return res.json({
        loginActivity,
        failedAttempts,
        passwordResets,
        rolePermissions: ROLE_PERMISSIONS,
      });
    } catch (error) {
      console.error("Admin security error:", error.message);
      return res.status(500).json({ message: "Unable to load security activity." });
    }
  });

  async function buildHealthSnapshot() {
    let database = false;
    let databaseError = null;
    try {
      await db.query("SELECT 1");
      database = true;
    } catch (error) {
      databaseError = error.message;
    }

    const email = Boolean(
      typeof emailDeliveryIsConfigured === "function" && emailDeliveryIsConfigured()
    );

    return {
      database,
      api: true,
      email,
      auth: true,
      databaseError,
      checkedAt: new Date().toISOString(),
    };
  }

  router.get("/system-health", async (_req, res) => {
    try {
      const health = await buildHealthSnapshot();
      return res.json({
        statuses: {
          database: health.database,
          api: health.api,
          email: health.email,
          auth: health.auth,
        },
        checkedAt: health.checkedAt,
      });
    } catch (error) {
      console.error("Admin system health error:", error.message);
      return res.status(500).json({ message: "Unable to evaluate system health." });
    }
  });

  router.get("/otp-mail-status", async (req, res) => {
    try {
      const payload = await buildAdminOtpMailStatus({
        sendTest: String(req.query.sendTest || "") === "1",
      });
      return res.json(payload);
    } catch (error) {
      console.error("Admin OTP mail status error:", error.message);
      return res.status(500).json({ message: "Unable to load mail delivery status." });
    }
  });

  router.get("/sync", async (_req, res) => {
    try {
      const health = await buildHealthSnapshot();
      let latestEvents = [];
      try {
        const eventsResult = await db.query(
          `SELECT id, triggered_by, status, database_ok, api_ok, email_ok, detail, created_at
           FROM admin_portal_sync_events
           ORDER BY created_at DESC
           LIMIT 20`
        );
        latestEvents = eventsResult.rows.map((row) => ({
          id: row.id,
          triggeredBy: row.triggered_by,
          status: row.status,
          databaseOk: row.database_ok,
          apiOk: row.api_ok,
          emailOk: row.email_ok,
          detail: row.detail,
          createdAt: row.created_at,
        }));
      } catch (error) {
        if (isMissingRelation(error)) {
          return migrationUnavailable(res);
        }
        throw error;
      }

      return res.json({
        health: {
          database: health.database,
          api: health.api,
          email: health.email,
          auth: health.auth,
          checkedAt: health.checkedAt,
        },
        events: latestEvents,
        documentSync: {
          description:
            "Upload hard-copy scans or soft-copy dental documents, review extracted patient/procedure fields, then sync into the clinic database.",
        },
      });
    } catch (error) {
      console.error("Admin sync status error:", error.message);
      return res.status(500).json({ message: "Unable to load sync status." });
    }
  });

  router.post("/sync", async (req, res) => {
    const health = await buildHealthSnapshot();
    const success = health.database;
    const detail = success
      ? "Synchronization checks completed successfully."
      : `Database check failed${health.databaseError ? `: ${health.databaseError}` : "."}`;

    try {
      const insertResult = await db.query(
        `INSERT INTO admin_portal_sync_events (
           triggered_by, status, database_ok, api_ok, email_ok, detail
         ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, triggered_by, status, database_ok, api_ok, email_ok, detail, created_at`,
        [
          String(req.admin.id),
          success ? "success" : "failed",
          health.database,
          true,
          health.email,
          detail,
        ]
      );

      const event = insertResult.rows[0];
      return res.status(success ? 200 : 503).json({
        result: {
          status: success ? "success" : "failed",
          database: health.database,
          api: true,
          email: health.email,
          auth: true,
          detail,
        },
        event: {
          id: event.id,
          triggeredBy: event.triggered_by,
          status: event.status,
          databaseOk: event.database_ok,
          apiOk: event.api_ok,
          emailOk: event.email_ok,
          detail: event.detail,
          createdAt: event.created_at,
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin sync run error:", error.message);
      return res.status(500).json({
        message: "Unable to record the synchronization result.",
        result: {
          status: "failed",
          database: health.database,
          api: true,
          email: health.email,
          auth: true,
          detail,
        },
      });
    }
  });

  router.get("/notifications", async (req, res) => {
    try {
      const result = await db.query(
        `SELECT id, type, title, body, entity_type, entity_id, read_at, created_at
         FROM admin_portal_notifications
         WHERE user_id = $1
         ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
         LIMIT 200`,
        [String(req.admin.id)]
      );
      const unread = await db.query(
        `SELECT COUNT(*)::int AS count
         FROM admin_portal_notifications
         WHERE user_id = $1 AND read_at IS NULL`,
        [String(req.admin.id)]
      );
      return res.json({
        notifications: result.rows.map((notification) => ({
          id: notification.id,
          type: notification.type,
          title: notification.title,
          body: notification.body,
          entityType: notification.entity_type,
          entityId: notification.entity_id,
          read: Boolean(notification.read_at),
          createdAt: notification.created_at,
        })),
        unreadCount: Number(unread.rows[0]?.count || 0),
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin notifications error:", error.message);
      return res.status(500).json({ message: "Unable to load notifications." });
    }
  });

  router.patch("/notifications/read-all", async (req, res) => {
    try {
      const result = await db.query(
        `UPDATE admin_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND read_at IS NULL`,
        [String(req.admin.id)]
      );
      return res.json({ markedRead: result.rowCount || 0 });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin mark all notifications read error:", error.message);
      return res.status(500).json({ message: "Unable to update notifications." });
    }
  });

  router.patch("/notifications/:id/read", async (req, res) => {
    const notificationId = numericId(req.params.id);
    if (!notificationId) {
      return res.status(400).json({ message: "A valid notification is required." });
    }

    try {
      const result = await db.query(
        `UPDATE admin_portal_notifications
         SET read_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND user_id = $2
         RETURNING id`,
        [notificationId, String(req.admin.id)]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Notification not found." });
      }
      return res.json({ message: "Notification marked as read." });
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin notification update error:", error.message);
      return res.status(500).json({ message: "Unable to update the notification." });
    }
  });

  router.get("/profile", (req, res) => {
    const admin = req.admin;
    return res.json({
      profile: {
        id: admin.id,
        firstName: admin.first_name || "",
        lastName: admin.last_name || "",
        fullName: `${admin.first_name || ""} ${admin.last_name || ""}`.trim(),
        email: admin.email || "",
        phone: admin.phone || "",
        role: "admin",
        status: (admin.status || "active").toLowerCase(),
        verified: Boolean(admin.is_verified),
        createdAt: admin.created_at || null,
      },
    });
  });

  router.put("/profile", async (req, res) => {
    const firstName = stringValue(req.body?.firstName, 80);
    const lastName = stringValue(req.body?.lastName, 80);
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);

    if (!firstName || !lastName || !email || !phone) {
      return res.status(400).json({
        message: "Name, email address, and phone number are required.",
      });
    }

    try {
      const result = await db.query(
        `UPDATE users
         SET first_name = $1, last_name = $2, email = $3, phone = $4
         WHERE id = $5
           AND LOWER(role) = 'admin'
         RETURNING id, first_name, last_name, email, phone, role, status, is_verified, created_at`,
        [firstName, lastName, email, phone, String(req.admin.id)]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Administrator profile not found." });
      }

      const admin = result.rows[0];
      req.admin = { ...req.admin, ...admin };
      return res.json({
        profile: {
          id: admin.id,
          firstName: admin.first_name || "",
          lastName: admin.last_name || "",
          fullName: `${admin.first_name || ""} ${admin.last_name || ""}`.trim(),
          email: admin.email || "",
          phone: admin.phone || "",
          role: "admin",
          status: (admin.status || "active").toLowerCase(),
          verified: Boolean(admin.is_verified),
          createdAt: admin.created_at || null,
        },
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That email address or phone number is already in use.",
        });
      }
      console.error("Admin profile update error:", error.message);
      return res.status(500).json({ message: "Unable to save the administrator profile." });
    }
  });

  router.put("/password", async (req, res) => {
    const currentPassword =
      typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        message: "Current password and new password are required.",
      });
    }
    if (newPassword.length < 10) {
      return res.status(400).json({
        message: "New password must be at least 10 characters long.",
      });
    }

    try {
      const match = await bcrypt.compare(currentPassword, req.admin.password_hash || "");
      if (!match) {
        return res.status(401).json({ message: "Current password is incorrect." });
      }

      const passwordHash = await bcrypt.hash(newPassword, 12);
      await updatePasswordHash(db, {
        userId: req.admin.id,
        passwordHash,
        whereSql: "AND LOWER(role) = 'admin'",
      });
      req.admin.password_hash = passwordHash;
      return res.json({ message: "Password updated successfully." });
    } catch (error) {
      console.error("Admin password update error:", error.message);
      return res.status(500).json({ message: "Unable to update the password." });
    }
  });

  router.get("/export/:report", async (req, res) => {
    const report = stringValue(req.params.report, 30)?.toLowerCase();
    let headers;
    let rows;
    let fileName;

    try {
      if (report === "patients") {
        const result = await db.query(
          `SELECT
             account.id,
             account.first_name,
             account.last_name,
             account.email,
             account.phone,
             account.status,
             account.is_verified,
             account.created_at,
             MAX(appointment.appointment_date) AS last_visit
           FROM users AS account
           LEFT JOIN patient_portal_appointments AS appointment
             ON appointment.user_id = account.id::text
           WHERE LOWER(account.role) = 'patient'
             AND COALESCE(account.is_archived, FALSE) = FALSE
           GROUP BY
             account.id, account.first_name, account.last_name, account.email, account.phone,
             account.status, account.is_verified, account.created_at
           ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
           LIMIT 5000`
        );
        headers = ["ID", "First Name", "Last Name", "Email", "Phone", "Status", "Verified", "Last Visit", "Created At"];
        rows = result.rows.map((row) => [
          row.id,
          row.first_name,
          row.last_name,
          row.email,
          row.phone,
          row.status,
          row.is_verified,
          row.last_visit,
          row.created_at,
        ]);
        fileName = "patients.csv";
      } else if (report === "staff") {
        const result = await db.query(
          `SELECT id, first_name, last_name, email, phone, status, is_verified, created_at
           FROM users
           WHERE LOWER(role) = 'staff'
             AND COALESCE(is_archived, FALSE) = FALSE
           ORDER BY last_name ASC NULLS LAST, first_name ASC NULLS LAST
           LIMIT 5000`
        );
        headers = ["ID", "First Name", "Last Name", "Email", "Phone", "Status", "Verified", "Created At"];
        rows = result.rows.map((row) => [
          row.id,
          row.first_name,
          row.last_name,
          row.email,
          row.phone,
          row.status,
          row.is_verified,
          row.created_at,
        ]);
        fileName = "staff.csv";
      } else if (report === "dentists") {
        const result = await db.query(
          `SELECT
             account.id,
             account.first_name,
             account.last_name,
             account.email,
             account.phone,
             account.status,
             account.is_verified,
             profile.specialization,
             profile.schedule_notes,
             account.created_at
           FROM users AS account
           LEFT JOIN admin_portal_dentist_profiles AS profile
             ON profile.user_id = account.id::text
           WHERE LOWER(account.role) = 'dentist'
             AND COALESCE(account.is_archived, FALSE) = FALSE
           ORDER BY account.last_name ASC NULLS LAST, account.first_name ASC NULLS LAST
           LIMIT 5000`
        );
        headers = [
          "ID",
          "First Name",
          "Last Name",
          "Email",
          "Phone",
          "Status",
          "Verified",
          "Specialization",
          "Schedule Notes",
          "Created At",
        ];
        rows = result.rows.map((row) => [
          row.id,
          row.first_name,
          row.last_name,
          row.email,
          row.phone,
          row.status,
          row.is_verified,
          row.specialization,
          row.schedule_notes,
          row.created_at,
        ]);
        fileName = "dentists.csv";
      } else if (report === "appointments") {
        const result = await db.query(
          `SELECT
             appointment.appointment_date,
             appointment.appointment_time,
             CONCAT_WS(' ', patient.first_name, patient.last_name) AS patient_name,
             appointment.service_name,
             appointment.dentist_name,
             appointment.status,
             appointment.estimated_cost
           FROM patient_portal_appointments AS appointment
           JOIN users AS patient ON patient.id::text = appointment.user_id
           ORDER BY appointment.appointment_date DESC, appointment.appointment_time DESC
           LIMIT 5000`
        );
        headers = ["Date", "Time", "Patient", "Treatment", "Dentist", "Status", "Estimated Cost"];
        rows = result.rows.map((row) => [
          row.appointment_date,
          row.appointment_time,
          row.patient_name,
          row.service_name,
          row.dentist_name,
          row.status,
          row.estimated_cost,
        ]);
        fileName = "appointments.csv";
      } else if (report === "accounts") {
        const result = await db.query(
          `SELECT id, first_name, last_name, email, phone, role, status, is_verified, created_at
           FROM users
           WHERE LOWER(role) IN ('admin', 'dentist', 'staff', 'patient')
             AND COALESCE(is_archived, FALSE) = FALSE
           ORDER BY role ASC, last_name ASC NULLS LAST, first_name ASC NULLS LAST
           LIMIT 5000`
        );
        headers = ["ID", "First Name", "Last Name", "Email", "Phone", "Role", "Status", "Verified", "Created At"];
        rows = result.rows.map((row) => [
          row.id,
          row.first_name,
          row.last_name,
          row.email,
          row.phone,
          row.role,
          row.status,
          row.is_verified,
          row.created_at,
        ]);
        fileName = "accounts.csv";
      } else {
        return res.status(404).json({ message: "That export report is not available." });
      }

      const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      return res.send(`\uFEFF${csv}`);
    } catch (error) {
      if (isMissingRelation(error)) {
        return migrationUnavailable(res);
      }
      console.error("Admin export error:", error.message);
      return res.status(500).json({ message: "Unable to export this report." });
    }
  });

  const RFID_ALLOWED_ROLES = new Set(["patient"]);

  router.get("/rfid", async (req, res) => {
    const search = stringValue(req.query.search, 120);
    const params = [];
    const clauses = [
      "LOWER(role) = 'patient'",
      "COALESCE(is_archived, FALSE) = FALSE",
    ];

    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(
        first_name ILIKE $${params.length}
        OR last_name ILIKE $${params.length}
        OR email ILIKE $${params.length}
        OR phone ILIKE $${params.length}
        OR id::text ILIKE $${params.length}
        OR COALESCE(rfid_tag, '') ILIKE $${params.length}
      )`);
    }

    try {
      const result = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, rfid_tag, created_at
         FROM users
         WHERE ${clauses.join(" AND ")}
         ORDER BY
           CASE WHEN rfid_tag IS NULL OR BTRIM(rfid_tag) = '' THEN 1 ELSE 0 END,
           last_name ASC NULLS LAST,
           first_name ASC NULLS LAST
         LIMIT 200`,
        params
      );
      return res.json({
        assignments: result.rows.map((row) => ({
          userId: row.id,
          firstName: row.first_name || "",
          lastName: row.last_name || "",
          fullName: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
          email: row.email || "",
          phone: row.phone || "",
          role: row.role,
          status: row.status,
          rfidTag: row.rfid_tag || null,
          createdAt: row.created_at,
        })),
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "RFID tags are not available. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Admin RFID list error:", error.message);
      return res.status(500).json({ message: "Unable to load RFID assignments." });
    }
  });

  router.put("/rfid", async (req, res) => {
    // Clients may send numeric userId (Postgres id); coerce before stringValue.
    const userId = stringValue(
      req.body?.userId != null || req.body?.user_id != null
        ? String(req.body?.userId ?? req.body?.user_id)
        : null,
      120
    );
    const rfidTag = stringValue(req.body?.rfidTag || req.body?.rfid_tag, 120);

    if (!userId || !rfidTag) {
      return res.status(400).json({ message: "userId and rfidTag are required." });
    }

    try {
      const targetResult = await db.query(
        `SELECT id, first_name, last_name, email, phone, role, status, rfid_tag
         FROM users
         WHERE id::text = $1
           AND COALESCE(is_archived, FALSE) = FALSE
         LIMIT 1`,
        [userId]
      );
      const target = targetResult.rows[0];
      if (!target) {
        return res.status(404).json({ message: "User not found." });
      }
      if (!RFID_ALLOWED_ROLES.has(String(target.role || "").toLowerCase())) {
        return res.status(400).json({
          message: "RFID tags can only be assigned to patient accounts.",
        });
      }

      const result = await db.query(
        `UPDATE users
         SET rfid_tag = $1
         WHERE id::text = $2
         RETURNING id, first_name, last_name, email, phone, role, status, rfid_tag, created_at`,
        [rfidTag, userId]
      );

      await writeAdminAudit(db, {
        actorId: req.admin.id,
        actorName: `${req.admin.first_name || ""} ${req.admin.last_name || ""}`.trim(),
        actorRole: "admin",
        action: "assign_rfid",
        targetType: "user",
        targetId: userId,
        targetLabel: result.rows[0].email || userId,
        result: "success",
        detail: `Assigned RFID tag ${rfidTag}.`,
        ipAddress: req.ip,
      });

      const row = result.rows[0];
      return res.json({
        message: `RFID tag ${rfidTag} assigned.`,
        assignment: {
          userId: row.id,
          firstName: row.first_name || "",
          lastName: row.last_name || "",
          fullName: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
          email: row.email || "",
          phone: row.phone || "",
          role: row.role,
          status: row.status,
          rfidTag: row.rfid_tag || null,
          createdAt: row.created_at,
        },
      });
    } catch (error) {
      if (error?.code === "23505") {
        return res.status(409).json({ message: "That RFID tag is already assigned to another user." });
      }
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "RFID tags are not available. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Admin RFID assign error:", error.message);
      return res.status(500).json({ message: "Unable to assign RFID tag." });
    }
  });

  router.delete("/rfid/:userId", async (req, res) => {
    const userId = stringValue(req.params.userId, 120);
    if (!userId) {
      return res.status(400).json({ message: "A valid user ID is required." });
    }

    try {
      const result = await db.query(
        `UPDATE users
         SET rfid_tag = NULL
         WHERE id::text = $1
           AND COALESCE(is_archived, FALSE) = FALSE
           AND LOWER(role) = 'patient'
         RETURNING id, first_name, last_name, email, phone, role, status, rfid_tag, created_at`,
        [userId]
      );
      if (!result.rows.length) {
        return res.status(404).json({ message: "Patient RFID assignment not found." });
      }

      await writeAdminAudit(db, {
        actorId: req.admin.id,
        actorName: `${req.admin.first_name || ""} ${req.admin.last_name || ""}`.trim(),
        actorRole: "admin",
        action: "clear_rfid",
        targetType: "user",
        targetId: userId,
        targetLabel: result.rows[0].email || userId,
        result: "success",
        detail: "Cleared RFID tag assignment.",
        ipAddress: req.ip,
      });

      const row = result.rows[0];
      return res.json({
        message: "RFID tag cleared.",
        assignment: {
          userId: row.id,
          firstName: row.first_name || "",
          lastName: row.last_name || "",
          fullName: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
          email: row.email || "",
          phone: row.phone || "",
          role: row.role,
          status: row.status,
          rfidTag: null,
          createdAt: row.created_at,
        },
      });
    } catch (error) {
      if (isMissingRelation(error)) {
        return res.status(503).json({
          message: "RFID tags are not available. Run npm run migrate:staff-operations.",
        });
      }
      console.error("Admin RFID clear error:", error.message);
      return res.status(500).json({ message: "Unable to clear RFID tag." });
    }
  });

  router.get("/prescription-attribution-review", async (_req, res) => {
    try {
      const rows = await prescriptions.listUnattributedPrescriptions(db);
      return res.json({
        prescriptions: rows,
        message: "These prescriptions have no verified originating branch and are excluded from staff processing queues.",
      });
    } catch (error) {
      if (error.code === "42P01" || error.code === "42703") {
        return res.status(503).json({
          message: "Run npm run migrate:prescription-branches before reviewing unattributed prescriptions.",
        });
      }
      console.error("Prescription attribution review error:", error.message);
      return res.status(500).json({ message: "Unable to load unattributed prescriptions." });
    }
  });

  router.get("/record-access-settings", async (_req, res) => {
    try {
      const grantMinutes = await recordAccess.loadGrantMinutes(db);
      return res.json({
        grantMinutes,
        minMinutes: recordAccess.GRANT_RANGE_MINUTES.min,
        maxMinutes: recordAccess.GRANT_RANGE_MINUTES.max,
      });
    } catch (error) {
      console.error("Record access settings error:", error.message);
      return res.status(500).json({ message: "Unable to load record access settings." });
    }
  });

  router.put("/record-access-settings", async (req, res) => {
    const requested = Number(req.body?.grantMinutes);
    if (!Number.isFinite(requested)) {
      return res.status(400).json({ message: "Enter a grant duration between 15 and 240 minutes." });
    }
    if (requested < recordAccess.GRANT_RANGE_MINUTES.min || requested > recordAccess.GRANT_RANGE_MINUTES.max) {
      return res.status(400).json({ message: "Grant duration must be between 15 and 240 minutes." });
    }
    try {
      const grantMinutes = await recordAccess.saveGrantMinutes(db, requested, req.admin.id);
      await writeAdminAudit(db, {
        actorId: req.admin.id,
        actorRole: "admin",
        action: "record_access_grant_minutes_updated",
        targetType: "setting",
        targetId: "record_access_grant_minutes",
        detail: `New grants last ${grantMinutes} minutes.`,
      });
      return res.json({
        grantMinutes,
        minMinutes: recordAccess.GRANT_RANGE_MINUTES.min,
        maxMinutes: recordAccess.GRANT_RANGE_MINUTES.max,
      });
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({ message: "Run npm run migrate:admin-portal before saving this setting." });
      }
      console.error("Record access settings save error:", error.message);
      return res.status(500).json({ message: "Unable to save record access settings." });
    }
  });

  router.get("/record-access-requests", async (req, res) => {
    try {
      const requests = await db.query(
        `SELECT request.id, request.clinical_record_id, request.requesting_dentist_id,
                request.requesting_branch_id, request.originating_branch_id, request.scope,
                request.status, request.reason, request.created_at, request.decided_at, request.decided_by,
                requester.first_name AS requester_first_name, requester.last_name AS requester_last_name
         FROM record_access_requests AS request
         LEFT JOIN users AS requester ON requester.id::text = request.requesting_dentist_id
         ORDER BY request.created_at DESC
         LIMIT 200`
      );
      const ids = requests.rows.map((row) => row.id);
      const decisions = ids.length
        ? await db.query(
            `SELECT request_id, actor_id, actor_role, action, created_at
             FROM record_access_decisions
             WHERE request_id = ANY($1::bigint[])
             ORDER BY created_at ASC`,
            [ids]
          )
        : { rows: [] };
      const grants = ids.length
        ? await db.query(
            `SELECT id, request_id, status, expires_at, scope, originating_branch_id, clinical_record_id
             FROM record_access_grants
             WHERE request_id = ANY($1::bigint[])`,
            [ids]
          )
        : { rows: [] };
      const logs = await db.query(
        `SELECT id, actor_id, actor_role, action, target_id, detail, created_at
         FROM admin_portal_audit_logs
         WHERE action LIKE 'record_access_%' OR action = 'cross_branch_chart_read' OR action = 'Document Data Import'
         ORDER BY created_at DESC
         LIMIT 100`
      );
      return res.json({
        requests: requests.rows.map((row) => ({
          id: row.id,
          patientRecordId: row.clinical_record_id,
          requesterId: row.requesting_dentist_id,
          requesterName: `${row.requester_first_name || ""} ${row.requester_last_name || ""}`.trim(),
          requestingBranchId: row.requesting_branch_id,
          originatingBranchId: row.originating_branch_id,
          scope: row.scope,
          reason: row.reason,
          status: row.status,
          createdAt: row.created_at,
          decidedAt: row.decided_at,
          decidedBy: row.decided_by,
          decisions: decisions.rows
            .filter((item) => String(item.request_id) === String(row.id))
            .map((item) => ({
              actorId: item.actor_id,
              actorRole: item.actor_role,
              action: item.action,
              createdAt: item.created_at,
            })),
          grant: grants.rows
            .filter((item) => String(item.request_id) === String(row.id))
            .map((item) => ({
              id: item.id,
              status: item.status,
              expiresAt: item.expires_at,
              scope: item.scope,
              originatingBranchId: item.originating_branch_id,
            }))[0] || null,
        })),
        accessLogs: logs.rows.map((row) => ({
          id: row.id,
          actorId: row.actor_id,
          actorRole: row.actor_role,
          action: row.action,
          patientRecordId: row.target_id,
          detail: row.detail,
          createdAt: row.created_at,
        })),
      });
    } catch (error) {
      if (error.code === "42P01") {
        return res.status(503).json({ message: "Run npm run migrate:record-access before reviewing record requests." });
      }
      console.error("Record access list error:", error.message);
      return res.status(500).json({ message: "Unable to load record access requests." });
    }
  });

  router.post("/record-access-requests/:id/decision", async (req, res) => {
    try {
      const result = await recordAccess.decideRequest(
        db,
        { ...req.admin, role: "admin" },
        req.params.id,
        String(req.body?.decision || "").toLowerCase()
      );
      return res.json({
        status: result.request.status,
        grant: result.grant
          ? { id: result.grant.id, status: result.grant.status, expiresAt: result.grant.expires_at }
          : null,
        duplicate: Boolean(result.duplicate),
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Record access decision error:", error.message);
      return res.status(500).json({ message: "Unable to decide the record request." });
    }
  });

  return router;
}

module.exports = {
  createAdminPortalRouter,
  requireAdminAccount,
  stringValue,
  normalizeEmail,
  normalizePhone,
  parseManageUserMobile,
  isIsoDate,
  isTime,
  numericId,
  csvCell,
  count,
};
