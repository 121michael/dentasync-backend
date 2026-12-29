import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const widget = fs.readFileSync(path.join(here, "components", "PatientAssistantWidget.jsx"), "utf8");
const css = fs.readFileSync(path.join(here, "index.css"), "utf8");

test("chat launcher stays lower-right and keeps the AI help hint dismissible", () => {
  assert.match(widget, /Need help\? Chat with our AI assistant\./);
  assert.match(widget, /Open AI Assistant/);
  assert.match(widget, /Close AI Assistant/);
  assert.match(widget, /Dismiss AI assistant hint/);
  assert.match(widget, /safe-area-inset-bottom/);
  assert.match(widget, /fab.top - FAB_GAP - BUBBLE_SIZE/);
  assert.doesNotMatch(widget, /mobile \? 6/);
  assert.match(widget, /patient-assistant__hint-shape/);
  assert.match(widget, /patient-assistant__hint-tail/);
  assert.match(css, /\.patient-assistant__hint/);
  assert.match(css, /\.patient-assistant__hint-tail/);
  assert.match(css, /patient-assistant-hint-in/);
  assert.match(widget, /patient-assistant__hint-cloud/);
  assert.match(css, /\.patient-assistant__hint-cloud/);
  assert.doesNotMatch(css, /\.patient-assistant__hint-tail i:last-child\s*\{[^}]*margin-bottom:\s*-/);
  assert.doesNotMatch(css, /patient-assistant__hint[^{]*\{[^}]*animation:[^;]*infinite/);
  assert.doesNotMatch(css, /\.patient-assistant__hint\s*\{[^}]*border-radius:\s*14px/);
});
