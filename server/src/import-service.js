import { transaction } from "./db.js";
import { newId } from "./security.js";

// Verarbeitet eine von n8n übermittelte Anfrage.
// Mögliche Ergebnisse: created, message_added, duplicate, assignment_required.
// Es wird nie automatisch eine Einladung, Zu- oder Absage ausgelöst.
export function importInboundMessage(db, config, connection, payload) {
  return transaction(db, () => {
    const landlordId = connection.landlord_id;

    const existing = db.prepare(
      "SELECT id, application_id FROM inbound_messages WHERE landlord_id = ? AND source = ? AND provider_message_id = ?"
    ).get(landlordId, payload.source, payload.providerMessageId);
    if (existing) {
      return {
        httpStatus: 200,
        body: { status: "duplicate", applicationId: existing.application_id ?? null, inboundMessageId: existing.id }
      };
    }

    const now = new Date().toISOString();
    const inbound = {
      id: newId(),
      landlord_id: landlordId,
      email_connection_id: connection.id,
      source: payload.source,
      provider_message_id: payload.providerMessageId,
      thread_id: payload.threadId,
      listing_external_id: payload.listingId,
      listing_title: payload.listingTitle,
      listing_url: payload.listingUrl,
      applicant_name: payload.applicantName,
      applicant_email: payload.applicantEmail,
      message: payload.message,
      received_at: new Date(payload.receivedAt).toISOString(),
      conversation_url: payload.conversationUrl,
      confidence: payload.confidence,
      parser_version: payload.parserVersion,
      uncertain_fields: JSON.stringify(payload.uncertainFields),
      created_at: now
    };

    // Antwort innerhalb eines bestehenden Verlaufs.
    if (payload.threadId) {
      const threadApplication = db.prepare(
        "SELECT id FROM applications WHERE landlord_id = ? AND source = ? AND source_thread_id = ? ORDER BY created_at LIMIT 1"
      ).get(landlordId, payload.source, payload.threadId);
      if (threadApplication) {
        insertInbound(db, { ...inbound, status: "imported", application_id: threadApplication.id });
        appendMessage(db, threadApplication.id, inbound);
        return { httpStatus: 200, body: { status: "message_added", applicationId: threadApplication.id } };
      }
    }

    const resolution = resolveListing(db, config, landlordId, payload);
    if (!resolution.listing) {
      insertInbound(db, { ...inbound, status: "assignment_required", assignment_reason: resolution.reason });
      return {
        httpStatus: 202,
        body: { status: "assignment_required", inboundMessageId: inbound.id, reason: resolution.reason }
      };
    }

    insertInbound(db, { ...inbound, status: "imported" });
    const result = attachToListing(db, inbound, resolution.listing);
    return { httpStatus: result.status === "created" ? 201 : 200, body: result };
  });
}

// Automatische Zuordnung nur bei eindeutiger Anzeigen-ID, bekanntem Inserat
// und ausreichender Erkennungssicherheit. Alles andere prüft der Vermieter.
function resolveListing(db, config, landlordId, payload) {
  if (!payload.listingId) return { reason: "listing_id_missing" };
  if (payload.uncertainFields.includes("listingId")) return { reason: "listing_uncertain" };
  if (payload.confidence < config.minAssignConfidence) return { reason: "low_confidence" };
  const listing = db.prepare(
    "SELECT * FROM listings WHERE landlord_id = ? AND external_source = ? AND external_listing_id = ?"
  ).get(landlordId, payload.source, payload.listingId);
  if (!listing) return { reason: "listing_unknown" };
  return { listing };
}

// Ordnet eine gespeicherte eingegangene Nachricht einem Inserat zu.
// Gleiche Person (gleiche E-Mail-Adresse) zum gleichen Inserat ergibt keinen zweiten Vorgang.
export function attachToListing(db, inbound, listing) {
  const now = new Date().toISOString();
  let applicant = inbound.applicant_email
    ? db.prepare("SELECT * FROM applicants WHERE landlord_id = ? AND email = ? ORDER BY created_at LIMIT 1")
      .get(inbound.landlord_id, inbound.applicant_email)
    : null;

  if (applicant) {
    const application = db.prepare(
      "SELECT id FROM applications WHERE landlord_id = ? AND listing_id = ? AND applicant_id = ? ORDER BY created_at LIMIT 1"
    ).get(inbound.landlord_id, listing.id, applicant.id);
    if (application) {
      linkInbound(db, inbound.id, application.id);
      appendMessage(db, application.id, inbound);
      return { status: "message_added", applicationId: application.id };
    }
    if (!applicant.name && inbound.applicant_name) {
      db.prepare("UPDATE applicants SET name = ? WHERE id = ?").run(inbound.applicant_name, applicant.id);
    }
  } else {
    applicant = { id: newId() };
    db.prepare("INSERT INTO applicants (id, landlord_id, name, email, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(applicant.id, inbound.landlord_id, inbound.applicant_name, inbound.applicant_email, now);
  }

  const applicationId = newId();
  db.prepare(`INSERT INTO applications
    (id, landlord_id, listing_id, applicant_id, phase, source, source_thread_id, conversation_url, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'inquiry', ?, ?, ?, ?, ?)`)
    .run(applicationId, inbound.landlord_id, listing.id, applicant.id, inbound.source, inbound.thread_id, inbound.conversation_url, now, now);
  linkInbound(db, inbound.id, applicationId);
  appendMessage(db, applicationId, inbound);
  return { status: "created", applicationId };
}

function insertInbound(db, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO inbound_messages (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...columns.map(column => row[column] ?? null));
}

function linkInbound(db, inboundId, applicationId) {
  db.prepare("UPDATE inbound_messages SET status = 'imported', assignment_reason = NULL, application_id = ? WHERE id = ?")
    .run(applicationId, inboundId);
}

function appendMessage(db, applicationId, inbound) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO application_messages (id, application_id, inbound_message_id, direction, body, sent_at, created_at)
    VALUES (?, ?, ?, 'inbound', ?, ?, ?)`)
    .run(newId(), applicationId, inbound.id, inbound.message, inbound.received_at, now);
  db.prepare("UPDATE applications SET updated_at = ? WHERE id = ?").run(now, applicationId);
}
