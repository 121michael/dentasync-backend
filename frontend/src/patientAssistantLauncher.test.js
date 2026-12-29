import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const widget = fs.readFileSync(path.join(here, "components", "PatientAssistantWidget.jsx"), "utf8");
const css = fs.readFileSync(path.join(here, "index.css"), "utf8");

test("chat launcher keeps a compact AI help preview window", () => {
  assert.match(widget, /Need help\? Chat with our AI assistant\./);
  assert.match(widget, /Open AI Assistant/);
  assert.match(widget, /Close AI Assistant/);
  assert.match(widget, /Close AI assistant preview/);
  assert.match(widget, /patient-assistant__hint-header/);
  assert.match(widget, /safe-area-inset-bottom/);
  assert.match(widget, /fab.top - FAB_GAP - BUBBLE_SIZE/);
  assert.doesNotMatch(widget, /mobile \? 6/);
  assert.doesNotMatch(widget, /patient-assistant__hint-shape/);
  assert.doesNotMatch(widget, /<circle /);
  assert.match(css, /\.patient-assistant__hint-header/);
  assert.match(css, /text-align: center/);
  assert.doesNotMatch(css, /\.patient-assistant__hint-shape/);
  assert.match(css, /patient-assistant-hint-in/);
  assert.doesNotMatch(css, /patient-assistant__hint[^{]*\{[^}]*animation:[^;]*infinite/);
});
