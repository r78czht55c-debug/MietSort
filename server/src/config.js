// Liest die Konfiguration ausschließlich aus Umgebungsvariablen.
// Secrets werden nie in Dateien geschrieben; siehe .env.example.

const DELIVERY_MODES = new Set(["disabled", "webhook"]);

function number(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Ungültige Zahl in der Konfiguration: ${value}`);
  return parsed;
}

export function loadConfig(env = process.env) {
  const config = {
    port: number(env.MIETSORT_API_PORT, 8787),
    host: env.MIETSORT_API_HOST || "127.0.0.1",
    databasePath: env.MIETSORT_DB_PATH || "./data/mietsort.sqlite",
    publicAppUrl: (env.MIETSORT_PUBLIC_APP_URL || "http://localhost:8000").replace(/\/$/, ""),
    // Ab dieser Erkennungssicherheit darf eine Anfrage automatisch einem Inserat zugeordnet werden.
    minAssignConfidence: number(env.IMPORT_MIN_ASSIGN_CONFIDENCE, 0.8),
    maxBodyBytes: number(env.IMPORT_MAX_BODY_BYTES, 262144),
    invitationTtlHours: number(env.INVITATION_TTL_HOURS, 72),
    // disabled: Einladung wird nur vorbereitet, nichts wird versendet (Standard).
    // webhook: Versandauftrag an n8n oder einen Maildienst.
    invitationDeliveryMode: env.INVITATION_DELIVERY_MODE || "disabled",
    invitationWebhookUrl: env.INVITATION_WEBHOOK_URL || "",
    invitationWebhookToken: env.INVITATION_WEBHOOK_TOKEN || "",
    // Solange gesetzt, gehen alle Einladungen ausschließlich an diese Testadresse.
    invitationTestRecipient: env.INVITATION_TEST_RECIPIENT || "",
    invitationAllowRealRecipients: env.INVITATION_ALLOW_REAL_RECIPIENTS === "true",
    // 32 Byte als Base64 für AES-256-GCM. Nur nötig, sobald Zugangsdaten im Backend liegen.
    credentialsEncryptionKey: env.CREDENTIALS_ENCRYPTION_KEY || ""
  };

  if (!DELIVERY_MODES.has(config.invitationDeliveryMode)) {
    throw new Error(`INVITATION_DELIVERY_MODE muss "disabled" oder "webhook" sein.`);
  }
  if (config.minAssignConfidence < 0 || config.minAssignConfidence > 1) {
    throw new Error("IMPORT_MIN_ASSIGN_CONFIDENCE muss zwischen 0 und 1 liegen.");
  }
  if (config.invitationDeliveryMode === "webhook") {
    if (!config.invitationWebhookUrl) throw new Error("INVITATION_WEBHOOK_URL fehlt für den Versandmodus webhook.");
    if (!config.invitationTestRecipient && !config.invitationAllowRealRecipients) {
      throw new Error("Im Versandmodus webhook muss INVITATION_TEST_RECIPIENT gesetzt sein oder INVITATION_ALLOW_REAL_RECIPIENTS=true bewusst gesetzt werden.");
    }
  }
  return config;
}
