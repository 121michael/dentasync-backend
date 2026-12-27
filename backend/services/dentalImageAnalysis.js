"use strict";

/**
 * Preliminary dental image review for the patient AI Assistant.
 * Never presents output as a clinical diagnosis.
 * Uses Gemini vision only when GEMINI_API_KEY is configured.
 */

const DISCLAIMER =
  "AI-generated information is preliminary and does not replace examination or diagnosis by a licensed dentist.";

const ASSESSMENT_SECTIONS = [
  "Image Observations",
  "Potential Areas of Concern",
  "Preliminary Assessment",
  "Recommended Next Steps",
  "Disclaimer",
];

function parseAssessmentSections(text) {
  const source = String(text || "");
  const sections = {};
  for (const title of ASSESSMENT_SECTIONS) {
    const next = ASSESSMENT_SECTIONS.filter((item) => item !== title).join("|");
    const match = source.match(
      new RegExp(
        `(?:^|\\n)\\s*(?:#{1,3}\\s*)?${title}\\s*:?\\s*([\\s\\S]*?)(?=\\n\\s*(?:#{1,3}\\s*)?(?:${next})\\s*:?|$)`,
        "i"
      )
    );
    if (match) sections[title] = match[1].trim();
  }
  return sections;
}

function formatStructuredAssessment(text) {
  const sections = parseAssessmentSections(text);
  const hasCore =
    sections["Image Observations"] ||
    sections["Potential Areas of Concern"] ||
    sections["Preliminary Assessment"];
  if (!hasCore) return null;
  const lines = ["AI-Assisted Preliminary Dental X-ray Assessment"];
  for (const title of ASSESSMENT_SECTIONS) {
    const body = sections[title] || (title === "Disclaimer" ? DISCLAIMER : "Not enough information from this image.");
    lines.push("", `${title}`, body);
  }
  return { text: lines.join("\n"), sections };
}

const IMAGE_MIME = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

async function prepareImageForProvider(buffer, mimeType) {
  const allowed = new Set(Object.values(IMAGE_MIME));
  if (!allowed.has(mimeType)) {
    return {
      ok: false,
      message:
        "This file type cannot be examined here. JPG, PNG, WEBP, and GIF images can be reviewed. PDF and other files are stored for your dentist, and I will not pretend to have seen them.",
    };
  }
  if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
    return { ok: false, message: "No image data was received, so I cannot examine an image." };
  }
  try {
    const sharp = require("sharp");
    const source = sharp(buffer, { failOn: "error", animated: false });
    const meta = await source.metadata();
    const format = meta.format;
    if (!IMAGE_MIME[format]) {
      return {
        ok: false,
        message:
          "I could not read this file as an image, so I did not examine it. Please upload a clear JPG, PNG, or WEBP dental photo or X-ray.",
      };
    }
    const cleaned = await source.rotate().toFormat(format).toBuffer();
    if (!cleaned.length) {
      return {
        ok: false,
        message: "I could not read this image, so I did not examine it.",
      };
    }
    return { ok: true, buffer: cleaned, mimeType: IMAGE_MIME[format] };
  } catch {
    return {
      ok: false,
      message:
        "This file looks corrupted or is not a readable image. I did not examine it. Please upload a clear JPG, PNG, or WEBP dental photo or X-ray.",
    };
  }
}

function unavailableResult(reason) {
  return {
    status: "unavailable",
    summary: reason,
    findings: null,
    confidence: null,
    possibleToothNumber: null,
    possibleSurface: null,
    disclaimer: DISCLAIMER,
    model: "none",
  };
}

function sensitivityPrompt(sensitivity) {
  const value = String(sensitivity || "balanced").toLowerCase();
  if (value === "conservative") {
    return "Sensitivity: conservative. Prefer uncertainty. Do not speculate about lesions. Send the patient to a dentist for almost any concerning visual finding. Keep urgent-care advice for severe symptoms.";
  }
  if (value === "aggressive") {
    return "Sensitivity: aggressive. You may point out possible areas a dentist should examine, but you still MUST NOT diagnose or prescribe treatment. Keep urgent-care advice when warning signs are present.";
  }
  return "Sensitivity: balanced. Stay cautious and preliminary. Never diagnose or replace a dentist.";
}

async function analyzeDentalImageBuffer({
  buffer,
  mimeType,
  fileName,
  question,
  diagnosticsSensitivity = "balanced",
  usageUserId = null,
  usageUserRole = "patient",
  db = null,
} = {}) {
  const prepared = await prepareImageForProvider(buffer, mimeType);
  if (!prepared.ok) {
    return unavailableResult(prepared.message);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return unavailableResult(
      "Your image was saved securely. Automated preliminary analysis is not configured on this server. I could not examine the image. Please share it with your dentist for professional review."
    );
  }

  const prompt = `You are Amethyst Dental's patient AI assistant inside DentaSync.
The patient uploaded a dental X-ray or dental photo. Analyze ONLY the attached image. Do not use the filename, the patient note, or assumed contents as evidence.
Patient note (context only, not evidence): ${question || "(none)"}

Reply in the same language the patient used (English, Filipino/Tagalog, or mixed Taglish). If the note is empty, use English.

STRICT SAFETY RULES:
- This is a preliminary informational review only. Never give a definitive diagnosis.
- Never prescribe medication. Never recommend invasive procedures.
- Never invent tooth numbers, measurements, or abnormalities.
- Only name a specific tooth when its location is reliably visible. Otherwise say the location cannot be determined.
- Use cautious phrases: "possible signs of", "may suggest", "requires professional evaluation".
- If the image is blurry, cropped, poorly contrasted, wrongly oriented, non-dental, or otherwise not assessable, say so and do not fill the sections with invented findings.
- Do not claim the image is normal when relevant structures cannot be assessed.
- Distinguish visible observations from uncertain interpretations.

When the image is assessable, you may describe possible findings involving dental caries, periapical radiolucencies, bone loss or periodontal changes, impacted or partially erupted teeth, suspected fractures or structural abnormalities, and other areas that need a dentist. Identify teeth, molar regions, jawbone, and visible structures only when they can actually be seen.

Respond in plain text with exactly these headings:
Image Observations
Potential Areas of Concern
Preliminary Assessment
Recommended Next Steps
Disclaimer

Image Observations: describe only structures that can actually be observed.
Potential Areas of Concern: possible findings and location when identifiable. State when evidence is insufficient.
Preliminary Assessment: what the observations may suggest, using cautious language. If the image cannot be assessed, say that here.
Recommended Next Steps: recommend evaluation by a licensed dentist, and further examination or imaging when appropriate.
Disclaimer: ${DISCLAIMER}

${sensitivityPrompt(diagnosticsSensitivity)}`;

  const { resolvedGeminiModel, geminiGenerateUrl, geminiRequestTimeoutMs } = require("./geminiModel");
  const model = resolvedGeminiModel();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), geminiRequestTimeoutMs());
  const { parseGeminiUsage, trackAiUsage, withAiUsageContext } = require("./aiUsage");
  return withAiUsageContext(
    {
      feature: "patient_image_analysis",
      userId: usageUserId,
      userRole: usageUserRole,
      db,
    },
    async () => {
      try {
        const response = await fetch(
          geminiGenerateUrl(apiKey, model),
          {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: prompt },
                    {
                      inline_data: {
                        mime_type: prepared.mimeType,
                        data: prepared.buffer.toString("base64"),
                      },
                    },
                  ],
                },
              ],
            }),
          }
        );

        if (!response.ok) {
          trackAiUsage({
            feature: "patient_image_analysis",
            outcome: "failed",
            httpStatus: response.status,
            model,
          });
          return unavailableResult(
            "I could not examine this image because the provider did not accept it. Your upload was saved. I will not describe findings from an image I could not access."
          );
        }

        const payload = await response.json();
        const text =
          payload?.candidates?.[0]?.content?.parts?.map((part) => part.text).join("\n").trim() ||
          "";
        const usage = parseGeminiUsage(payload);

        if (!text) {
          trackAiUsage({
            feature: "patient_image_analysis",
            outcome: "failed",
            httpStatus: 200,
            model,
            usage,
          });
          return unavailableResult(
            "I could not examine this image because the provider returned no description. Your upload was saved. I will not invent findings."
          );
        }

        trackAiUsage({
          feature: "patient_image_analysis",
          outcome: "success",
          httpStatus: 200,
          model,
          usage,
        });

        const toothMatch = text.match(/\b([1-4][1-8])\b/);
        const surfaceMatch = text.match(
          /\b(occlusal|incisal|buccal|facial|lingual|palatal|mesial|distal)\b/i
        );
        const structured = formatStructuredAssessment(text);
        const summary = structured
          ? structured.text
          : text.includes(DISCLAIMER)
            ? text
            : `${text}\n\nDisclaimer\n${DISCLAIMER}`;

        return {
          status: "completed",
          summary,
          findings: {
            raw: text,
            sections: structured?.sections || null,
            possibleToothNumber: toothMatch ? toothMatch[1] : null,
            possibleSurface: surfaceMatch ? surfaceMatch[1].toLowerCase() : null,
          },
          confidence: null,
          possibleToothNumber: toothMatch ? toothMatch[1] : null,
          possibleSurface: surfaceMatch ? surfaceMatch[1].toLowerCase() : null,
          disclaimer: DISCLAIMER,
          model,
        };
      } catch (error) {
        console.warn("Dental image analysis failed.");
        trackAiUsage({
          feature: "patient_image_analysis",
          outcome: "failed",
          model,
        });
        return unavailableResult(
          "I could not examine this image because the provider request failed or timed out. Your upload was saved. I will not describe findings from an image I could not access."
        );
      } finally {
        clearTimeout(timer);
      }
    }
  );
}

async function readOwnedPatientImage(db, uploadDirectory, userId, documentId) {
  const path = require("path");
  const fs = require("fs");
  if (!db || !documentId || !userId) return { ok: false, reason: "missing" };
  let row = null;
  try {
    const result = await db.query(
      `SELECT original_name, stored_name, mime_type
       FROM patient_portal_documents
       WHERE id = $1 AND user_id = $2 AND document_type = 'xray'`,
      [documentId, String(userId)]
    );
    row = result.rows[0] || null;
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!row) return { ok: false, reason: "forbidden" };
  const filePath = path.resolve(uploadDirectory, row.stored_name);
  if (path.dirname(filePath) !== path.resolve(uploadDirectory) || !fs.existsSync(filePath)) {
    return { ok: false, reason: "missing-file" };
  }
  return {
    ok: true,
    buffer: fs.readFileSync(filePath),
    mimeType: row.mime_type,
    originalName: row.original_name,
  };
}

module.exports = {
  DISCLAIMER,
  ASSESSMENT_SECTIONS,
  parseAssessmentSections,
  formatStructuredAssessment,
  prepareImageForProvider,
  analyzeDentalImageBuffer,
  readOwnedPatientImage,
};
