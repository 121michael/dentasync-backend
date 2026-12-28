import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const page = fs.readFileSync(path.join(here, "DentistRecordsPage.jsx"), "utf8");
const css = fs.readFileSync(path.join(here, "../index.css"), "utf8");
const profile = fs.readFileSync(path.join(here, "ProfilePage.jsx"), "utf8");

test("Dentist Patient Details uses four My Profile style cards in order", () => {
  assert.match(profile, /className="profile-menu"/);
  assert.match(profile, /profile-menu__item/);
  assert.match(page, /const RECORD_MENU = \[/);
  assert.match(page, /className="profile-menu"/);
  assert.match(page, /Back to Patient Records/);
  assert.match(page, /Back to patient cards/);
  assert.match(page, /Patient ID ·/);
  assert.match(page, /View and update your personal details/);
  assert.match(page, /Manage your emergency contact details/);
  assert.match(page, /Review your dental and clinical information/);
  assert.match(page, /View your coverage and wellness information/);
  const personal = page.indexOf('title: "Personal Information"');
  const emergency = page.indexOf('title: "Emergency Contact"');
  const clinical = page.indexOf('title: "Clinical Information"');
  const coverage = page.indexOf('title: "Coverage and Wellness"');
  assert.ok(personal >= 0 && emergency > personal && clinical > emergency && coverage > clinical);
  assert.doesNotMatch(page, /title: "Account Security"/);
});

test("Dental Documents card shows the file folder, not the allergies card", () => {
  assert.match(page, /id: "documents"/);
  assert.match(page, /title: "Dental Documents"/);
  assert.match(page, /ref=\{filesSectionRef\}/);
  const clinicalInfo = page.indexOf("<h2>Clinical Information</h2>");
  const beforeClinical = page.lastIndexOf("{recordSection ===", clinicalInfo);
  const clinicalGate = page.slice(beforeClinical, clinicalInfo);
  assert.match(clinicalGate, /recordSection === "clinical" \? \(/);
  assert.doesNotMatch(clinicalGate, /"documents"/);
  const filesSection = page.indexOf("ref={filesSectionRef}");
  const beforeFiles = page.lastIndexOf("{recordSection ===", filesSection);
  assert.match(page.slice(beforeFiles, filesSection), /"documents"/);
  const treatmentHistory = page.indexOf("<h2>Dental Treatment History</h2>");
  assert.ok(filesSection >= 0 && filesSection < treatmentHistory);
  assert.match(
    page,
    /item\.id === "clinical" \|\| item\.id === "documents" \|\| item\.id === "xrays"/
  );
});

test("Patient Details keeps authorized actions and status badges", () => {
  assert.match(page, /unlockDentistRecordAccess/);
  assert.match(page, /StatusBadge/);
  assert.match(page, /Request Record Access/);
  assert.match(page, /Add Treatment/);
  assert.match(page, /<h2>Dental Treatment History<\/h2>/);
  assert.match(css, /\.dentist-record-toolbar/);
  assert.match(css, /body:has\(\.dentist-patient-record-page\) \.role-bottom-dock--wide/);
});
