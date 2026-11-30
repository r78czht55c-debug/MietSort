import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export function newId() {
  return randomUUID();
}

// Zufälliges, URL-taugliches Geheimnis (API-Schlüssel, Einladungs-Token).
export function newSecret(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

// Gespeichert wird nur der Hash, nie das Geheimnis selbst.
export function hashSecret(secret) {
  return createHash("sha256").update(String(secret), "utf8").digest("hex");
}

export function safeEqualHex(a, b) {
  const left = Buffer.from(String(a), "hex");
  const right = Buffer.from(String(b), "hex");
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function keyFrom(base64Key) {
  const key = Buffer.from(base64Key || "", "base64");
  if (key.length !== 32) throw new Error("CREDENTIALS_ENCRYPTION_KEY muss 32 Byte (Base64) lang sein.");
  return key;
}

// AES-256-GCM für spätere Postfach-Zugangsdaten (z. B. OAuth-Refresh-Tokens).
// Im Prototyp liegen Postfach-Zugangsdaten ausschließlich im n8n-Credential-Store.
export function encryptSecret(plaintext, base64Key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(base64Key), iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
}

export function decryptSecret(payload, base64Key) {
  const [version, iv, tag, data] = String(payload).split(":");
  if (version !== "v1") throw new Error("Unbekanntes Verschlüsselungsformat.");
  const decipher = createDecipheriv("aes-256-gcm", keyFrom(base64Key), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}
