import { createServer } from "node:http";
import { transaction } from "./db.js";
import { attachToListing, importInboundMessage } from "./import-service.js";
import { checkInvitationToken, createInvitation, HttpError } from "./invitations.js";
import { hashSecret, newId } from "./security.js";
import { validateImportPayload, ValidationError } from "./validation.js";

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

function bearer(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  return match ? match[1] : null;
}

async function readJson(req, maxBytes) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new HttpError(415, "content_type_must_be_json");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "payload_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

export function createApp({ db, config, logger, fetchImpl = fetch }) {
  // n8n authentifiziert sich mit dem Import-Token einer aktiven E-Mail-Verbindung.
  const authenticateConnection = req => {
    const token = bearer(req);
    if (!token) throw new HttpError(401, "missing_token");
    const connection = db.prepare("SELECT * FROM email_connections WHERE import_token_hash = ?").get(hashSecret(token));
    if (!connection) throw new HttpError(401, "invalid_token");
    if (connection.status !== "active") throw new HttpError(403, "connection_disconnected");
    return connection;
  };

  // Prototyp: Vermieter-API-Schlüssel statt Login. Wird durch die spätere App-Anmeldung ersetzt.
  const authenticateLandlord = req => {
    const token = bearer(req);
    if (!token) throw new HttpError(401, "missing_token");
    const landlord = db.prepare("SELECT id FROM landlords WHERE api_key_hash = ?").get(hashSecret(token));
    if (!landlord) throw new HttpError(401, "invalid_token");
    return landlord;
  };

  const routes = [
    ["GET", /^\/api\/health$/, () => [200, { status: "ok" }]],

    ["GET", /^\/api\/integrations\/email\/ping$/, ({ req }) => {
      const connection = authenticateConnection(req);
      return [200, { status: "ok", connectionId: connection.id, provider: connection.provider }];
    }],

    ["POST", /^\/api\/integrations\/email\/import$/, async ({ req }) => {
      const connection = authenticateConnection(req);
      const payload = validateImportPayload(await readJson(req, config.maxBodyBytes));
      const result = importInboundMessage(db, config, connection, payload);
      logger.info("email_import.processed", {
        connectionId: connection.id,
        status: result.body.status,
        applicationId: result.body.applicationId ?? null,
        inboundMessageId: result.body.inboundMessageId ?? null,
        reason: result.body.reason ?? null,
        parserVersion: payload.parserVersion
      });
      return [result.httpStatus, result.body];
    }],

    ["GET", /^\/api\/invitations\/([A-Za-z0-9_-]{20,})$/, ({ params }) => [200, checkInvitationToken(db, params[0])]],

    ["GET", /^\/api\/landlord\/listings$/, ({ req }) => {
      const landlord = authenticateLandlord(req);
      return [200, { listings: db.prepare("SELECT id, title, external_source AS externalSource, external_listing_id AS externalListingId, external_url AS externalUrl FROM listings WHERE landlord_id = ? ORDER BY created_at").all(landlord.id) }];
    }],

    ["POST", /^\/api\/landlord\/listings$/, async ({ req }) => {
      const landlord = authenticateLandlord(req);
      const body = await readJson(req, 16384);
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 300) throw new ValidationError([{ field: "title", code: "required" }]);
      const externalListingId = body.externalListingId ? String(body.externalListingId).trim() : null;
      if (externalListingId && !/^[A-Za-z0-9_-]{1,64}$/.test(externalListingId)) {
        throw new ValidationError([{ field: "externalListingId", code: "invalid_format" }]);
      }
      const id = newId();
      try {
        db.prepare("INSERT INTO listings (id, landlord_id, title, external_source, external_listing_id, external_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, landlord.id, title, externalListingId ? (body.externalSource || "kleinanzeigen") : null, externalListingId, body.externalUrl || null, new Date().toISOString());
      } catch (error) {
        if (/UNIQUE/.test(error.message)) throw new HttpError(409, "listing_already_exists");
        throw error;
      }
      return [201, { id }];
    }],

    ["GET", /^\/api\/landlord\/applications$/, ({ req }) => {
      const landlord = authenticateLandlord(req);
      const applications = db.prepare(`
        SELECT a.id, a.phase, a.source, a.conversation_url AS conversationUrl, a.created_at AS createdAt, a.updated_at AS updatedAt,
               l.id AS listingId, l.title AS listingTitle, ap.name AS applicantName, ap.email AS applicantEmail,
               (SELECT COUNT(*) FROM application_messages m WHERE m.application_id = a.id) AS messageCount,
               (SELECT status FROM invitations i WHERE i.application_id = a.id ORDER BY i.created_at DESC LIMIT 1) AS invitationStatus
        FROM applications a JOIN listings l ON l.id = a.listing_id JOIN applicants ap ON ap.id = a.applicant_id
        WHERE a.landlord_id = ? ORDER BY a.updated_at DESC`).all(landlord.id);
      return [200, { applications }];
    }],

    ["GET", /^\/api\/landlord\/applications\/([\w-]+)$/, ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const application = db.prepare("SELECT id, listing_id AS listingId, applicant_id AS applicantId, phase, created_at AS createdAt FROM applications WHERE id = ? AND landlord_id = ?").get(params[0], landlord.id);
      if (!application) throw new HttpError(404, "application_not_found");
      const messages = db.prepare("SELECT id, direction, body, sent_at AS sentAt FROM application_messages WHERE application_id = ? ORDER BY sent_at").all(application.id);
      return [200, { ...application, messages }];
    }],

    ["DELETE", /^\/api\/landlord\/applications\/([\w-]+)$/, ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const deleted = transaction(db, () => {
        const row = db.prepare("SELECT applicant_id FROM applications WHERE id = ? AND landlord_id = ?").get(params[0], landlord.id);
        if (!row) return false;
        // Nachrichten, eingegangene Rohdaten und Einladungen werden per Fremdschlüssel mitgelöscht.
        db.prepare("DELETE FROM applications WHERE id = ?").run(params[0]);
        db.prepare("DELETE FROM applicants WHERE id = ? AND NOT EXISTS (SELECT 1 FROM applications WHERE applicant_id = ?)").run(row.applicant_id, row.applicant_id);
        return true;
      });
      if (!deleted) throw new HttpError(404, "application_not_found");
      logger.info("application.deleted", { applicationId: params[0] });
      return [200, { status: "deleted" }];
    }],

    ["GET", /^\/api\/landlord\/inbound-messages$/, ({ req, url }) => {
      const landlord = authenticateLandlord(req);
      const status = url.searchParams.get("status") || "assignment_required";
      const items = db.prepare(`
        SELECT id, status, assignment_reason AS reason, listing_external_id AS listingId, listing_title AS listingTitle,
               listing_url AS listingUrl, applicant_name AS applicantName, applicant_email AS applicantEmail, message,
               received_at AS receivedAt, confidence, parser_version AS parserVersion, uncertain_fields AS uncertainFields
        FROM inbound_messages WHERE landlord_id = ? AND status = ? ORDER BY received_at DESC`).all(landlord.id, status)
        .map(item => ({ ...item, uncertainFields: JSON.parse(item.uncertainFields) }));
      return [200, { inboundMessages: items }];
    }],

    // Vermieter korrigiert beziehungsweise bestätigt die Inseratszuordnung.
    ["POST", /^\/api\/landlord\/inbound-messages\/([\w-]+)\/assign$/, async ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const body = await readJson(req, 4096);
      const result = transaction(db, () => {
        const inbound = db.prepare("SELECT * FROM inbound_messages WHERE id = ? AND landlord_id = ?").get(params[0], landlord.id);
        if (!inbound) throw new HttpError(404, "inbound_message_not_found");
        if (inbound.status !== "assignment_required") throw new HttpError(409, "already_assigned", { applicationId: inbound.application_id });
        const listing = db.prepare("SELECT * FROM listings WHERE id = ? AND landlord_id = ?").get(body?.listingId, landlord.id);
        if (!listing) throw new HttpError(404, "listing_not_found");
        return attachToListing(db, inbound, listing);
      });
      logger.info("inbound_message.assigned", { inboundMessageId: params[0], status: result.status, applicationId: result.applicationId });
      return [result.status === "created" ? 201 : 200, result];
    }],

    ["DELETE", /^\/api\/landlord\/inbound-messages\/([\w-]+)$/, ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const info = db.prepare("DELETE FROM inbound_messages WHERE id = ? AND landlord_id = ? AND status = 'assignment_required'").run(params[0], landlord.id);
      if (!info.changes) throw new HttpError(404, "inbound_message_not_found");
      return [200, { status: "deleted" }];
    }],

    // "Zu MietSort einladen": nur durch aktive Entscheidung des Vermieters.
    ["POST", /^\/api\/landlord\/applications\/([\w-]+)\/invitations$/, async ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const result = await createInvitation(db, config, { landlordId: landlord.id, applicationId: params[0], fetchImpl, logger });
      return [201, result];
    }],

    ["GET", /^\/api\/landlord\/email-connections$/, ({ req }) => {
      const landlord = authenticateLandlord(req);
      return [200, { emailConnections: db.prepare("SELECT id, provider, label, status, created_at AS createdAt, disconnected_at AS disconnectedAt FROM email_connections WHERE landlord_id = ?").all(landlord.id) }];
    }],

    // Postfachverbindung trennen: das Import-Token wird sofort ungültig.
    ["POST", /^\/api\/landlord\/email-connections\/([\w-]+)\/disconnect$/, ({ req, params }) => {
      const landlord = authenticateLandlord(req);
      const info = db.prepare("UPDATE email_connections SET status = 'disconnected', disconnected_at = ?, encrypted_credentials = NULL WHERE id = ? AND landlord_id = ?")
        .run(new Date().toISOString(), params[0], landlord.id);
      if (!info.changes) throw new HttpError(404, "email_connection_not_found");
      logger.info("email_connection.disconnected", { connectionId: params[0] });
      return [200, { status: "disconnected" }];
    }]
  ];

  const corsHeaders = req => req.headers.origin === config.publicAppUrl ? {
    "access-control-allow-origin": config.publicAppUrl,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, DELETE",
    vary: "Origin"
  } : {};

  return async function handle(req, res) {
    const started = Date.now();
    const url = new URL(req.url, "http://localhost");
    const cors = url.pathname.startsWith("/api/landlord/") ? corsHeaders(req) : {};
    let status = 500;
    try {
      if (req.method === "OPTIONS") {
        status = 204;
        res.writeHead(204, cors);
        return res.end();
      }
      const candidates = routes.filter(([, pattern]) => pattern.test(url.pathname));
      if (!candidates.length) throw new HttpError(404, "not_found");
      const route = candidates.find(([method]) => method === req.method);
      if (!route) throw new HttpError(405, "method_not_allowed");
      const params = route[1].exec(url.pathname).slice(1);
      const [code, body] = await route[2]({ req, url, params });
      status = code;
      json(res, code, body, cors);
    } catch (error) {
      if (error instanceof ValidationError) {
        status = 400;
        json(res, 400, { status: "error", error: "validation_failed", details: error.details }, cors);
      } else if (error instanceof HttpError) {
        status = error.httpStatus;
        json(res, status, { status: "error", error: error.code, ...error.extra }, cors);
      } else {
        status = 500;
        // Fehlermeldung ohne Request-Inhalt protokollieren.
        logger.error("request.failed", { path: url.pathname, error: error?.name || "Error" });
        json(res, 500, { status: "error", error: "internal_error" }, cors);
      }
    } finally {
      logger.info("request", { method: req.method, path: url.pathname, status, ms: Date.now() - started });
    }
  };
}

export function createHttpServer(options) {
  return createServer(createApp(options));
}
