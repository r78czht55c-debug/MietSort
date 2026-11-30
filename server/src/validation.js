// Validierung des Import-Payloads aus n8n. Unbekannte Felder werden abgelehnt,
// damit keine ungeplanten personenbezogenen Daten gespeichert werden.

export class ValidationError extends Error {
  constructor(details) {
    super("Ungültige Anfrage");
    this.details = details;
  }
}

const SOURCES = new Set(["kleinanzeigen"]);
const UNCERTAIN_FIELD_NAMES = new Set([
  "listingId", "listingTitle", "listingUrl", "applicantName", "applicantEmail", "message", "threadId", "conversationUrl"
]);

const STRING_LIMITS = {
  providerMessageId: 998,
  threadId: 998,
  listingId: 64,
  listingTitle: 300,
  listingUrl: 2048,
  applicantName: 200,
  applicantEmail: 320,
  message: 20000,
  receivedAt: 64,
  conversationUrl: 2048,
  parserVersion: 32
};

const ALLOWED_KEYS = new Set(["source", "confidence", "uncertainFields", ...Object.keys(STRING_LIMITS)]);
const REQUIRED = ["providerMessageId", "message", "receivedAt", "parserVersion"];

const EMAIL = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const HTTPS_URL = /^https:\/\/[^\s]+$/i;

// Leere Zeichenketten gelten als "nicht vorhanden" und werden zu null.
function optionalString(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function validateImportPayload(body) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError([{ field: "body", code: "not_an_object" }]);
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) errors.push({ field: key, code: "unknown_field" });
  }

  if (!SOURCES.has(body.source)) errors.push({ field: "source", code: "unsupported_source" });

  const result = { source: body.source };
  for (const [field, limit] of Object.entries(STRING_LIMITS)) {
    const value = optionalString(body[field]);
    if (value === undefined) {
      errors.push({ field, code: "must_be_string" });
      continue;
    }
    if (value !== null && value.length > limit) errors.push({ field, code: "too_long", limit });
    result[field] = value;
  }

  for (const field of REQUIRED) {
    if (result[field] === null || result[field] === undefined) errors.push({ field, code: "required" });
  }

  if (result.applicantEmail) {
    result.applicantEmail = result.applicantEmail.toLowerCase();
    if (!EMAIL.test(result.applicantEmail)) errors.push({ field: "applicantEmail", code: "invalid_email" });
  }
  if (result.receivedAt && (!ISO_DATE.test(result.receivedAt) || Number.isNaN(Date.parse(result.receivedAt)))) {
    errors.push({ field: "receivedAt", code: "invalid_datetime" });
  }
  for (const field of ["listingUrl", "conversationUrl"]) {
    if (result[field] && !HTTPS_URL.test(result[field])) errors.push({ field, code: "invalid_url" });
  }
  if (result.listingId && !/^[A-Za-z0-9_-]+$/.test(result.listingId)) {
    errors.push({ field: "listingId", code: "invalid_format" });
  }

  if (typeof body.confidence !== "number" || !Number.isFinite(body.confidence) || body.confidence < 0 || body.confidence > 1) {
    errors.push({ field: "confidence", code: "must_be_between_0_and_1" });
  } else {
    result.confidence = body.confidence;
  }

  const uncertain = body.uncertainFields ?? [];
  if (!Array.isArray(uncertain) || uncertain.some(item => !UNCERTAIN_FIELD_NAMES.has(item))) {
    errors.push({ field: "uncertainFields", code: "invalid_value" });
  } else {
    result.uncertainFields = [...new Set(uncertain)];
  }

  if (errors.length) throw new ValidationError(errors);
  return result;
}
