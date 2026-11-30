import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Schema-Migrationen in fester Reihenfolge. Neue Änderungen nur anhängen.
const MIGRATIONS = [
  `
  -- Vermieter (Mandant). Im Prototyp ohne Login; Zugriff über einen API-Schlüssel.
  CREATE TABLE landlords (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    api_key_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  -- E-Mail-Verbindung eines Vermieters. Jede Verbindung hat ein eigenes Import-Token.
  -- Postfach-Zugangsdaten liegen im Prototyp nur im n8n-Credential-Store.
  -- encrypted_credentials ist für die spätere OAuth-Anbindung im Backend vorgesehen.
  CREATE TABLE email_connections (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('imap', 'gmail', 'microsoft')),
    label TEXT NOT NULL,
    import_token_hash TEXT NOT NULL UNIQUE,
    encrypted_credentials TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
    created_at TEXT NOT NULL,
    disconnected_at TEXT
  );

  -- Inserat beziehungsweise Objekt.
  CREATE TABLE listings (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    external_source TEXT,
    external_listing_id TEXT,
    external_url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (landlord_id, external_source, external_listing_id)
  );

  -- Interessent, je Vermieter getrennt.
  CREATE TABLE applicants (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    name TEXT,
    email TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX applicants_by_email ON applicants (landlord_id, email);

  -- Bewerbung beziehungsweise Vorgang. phase entspricht den Phasen im Frontend.
  CREATE TABLE applications (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    applicant_id TEXT NOT NULL REFERENCES applicants(id) ON DELETE CASCADE,
    phase TEXT NOT NULL DEFAULT 'inquiry'
      CHECK (phase IN ('inquiry', 'viewing', 'interest', 'selection', 'decision')),
    source TEXT NOT NULL,
    source_thread_id TEXT,
    conversation_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX applications_by_thread ON applications (landlord_id, source, source_thread_id);

  -- Eingegangene Nachricht. Idempotenz über (Vermieter, Quelle, Provider-Nachrichten-ID).
  CREATE TABLE inbound_messages (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    email_connection_id TEXT REFERENCES email_connections(id) ON DELETE SET NULL,
    source TEXT NOT NULL,
    provider_message_id TEXT NOT NULL,
    thread_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('imported', 'assignment_required')),
    assignment_reason TEXT,
    application_id TEXT REFERENCES applications(id) ON DELETE CASCADE,
    listing_external_id TEXT,
    listing_title TEXT,
    listing_url TEXT,
    applicant_name TEXT,
    applicant_email TEXT,
    message TEXT NOT NULL,
    received_at TEXT NOT NULL,
    conversation_url TEXT,
    confidence REAL NOT NULL,
    parser_version TEXT NOT NULL,
    uncertain_fields TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    UNIQUE (landlord_id, source, provider_message_id)
  );

  -- Nachrichtenverlauf eines Vorgangs. Der Originaltext bleibt unverändert.
  CREATE TABLE application_messages (
    id TEXT PRIMARY KEY,
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    inbound_message_id TEXT REFERENCES inbound_messages(id) ON DELETE SET NULL,
    direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    body TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Einladung zu MietSort. Wird nur durch eine aktive Entscheidung des Vermieters erstellt.
  CREATE TABLE invitations (
    id TEXT PRIMARY KEY,
    landlord_id TEXT NOT NULL REFERENCES landlords(id) ON DELETE CASCADE,
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    applicant_id TEXT NOT NULL REFERENCES applicants(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('prepared', 'sent', 'failed', 'accepted', 'revoked')),
    delivery_mode TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    sent_at TEXT,
    last_error TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `
];

export function openDatabase(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(db.prepare("SELECT version FROM schema_migrations").all().map(row => row.version));
  MIGRATIONS.forEach((sql, index) => {
    const version = index + 1;
    if (applied.has(version)) return;
    transaction(db, () => {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(version, new Date().toISOString());
    });
  });
}

export function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
