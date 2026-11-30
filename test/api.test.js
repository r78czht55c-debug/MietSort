import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { createHttpServer } from "../server/src/app.js";
import { loadConfig } from "../server/src/config.js";
import { openDatabase } from "../server/src/db.js";
import { createLogger } from "../server/src/log.js";
import { decryptSecret, encryptSecret, hashSecret, newId, newSecret } from "../server/src/security.js";
import { extract, fromImapResolved } from "../n8n/parser/kleinanzeigen-parser.js";
import { loadFixture } from "./helpers/eml.js";

const payloadFrom = name => extract(fromImapResolved(loadFixture(name)));

function seed(db) {
  const now = new Date().toISOString();
  const ids = {};
  for (const who of ["A", "B"]) {
    const landlordId = newId();
    const apiKey = newSecret();
    const importToken = newSecret();
    const connectionId = newId();
    db.prepare("INSERT INTO landlords (id, display_name, api_key_hash, created_at) VALUES (?, ?, ?, ?)").run(landlordId, `Vermieter ${who}`, hashSecret(apiKey), now);
    db.prepare("INSERT INTO email_connections (id, landlord_id, provider, label, import_token_hash, created_at) VALUES (?, ?, 'imap', 'Test', ?, ?)").run(connectionId, landlordId, hashSecret(importToken), now);
    ids[who] = { landlordId, apiKey, importToken, connectionId };
  }
  ids.A.listingId = newId();
  db.prepare("INSERT INTO listings (id, landlord_id, title, external_source, external_listing_id, created_at) VALUES (?, ?, 'Helle 2-Zimmer-Wohnung', 'kleinanzeigen', '2901234567', ?)").run(ids.A.listingId, ids.A.landlordId, now);
  ids.A.secondListingId = newId();
  db.prepare("INSERT INTO listings (id, landlord_id, title, created_at) VALUES (?, ?, 'Altbauwohnung am Park', ?)").run(ids.A.secondListingId, ids.A.landlordId, now);
  return ids;
}

function setup(env = {}) {
  const ctx = { webhookCalls: [], webhookStatus: 200 };
  const fetchImpl = async (url, init) => {
    ctx.webhookCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: ctx.webhookStatus < 400, status: ctx.webhookStatus };
  };
  before(async () => {
    ctx.config = loadConfig({ MIETSORT_DB_PATH: ":memory:", ...env });
    ctx.server = createHttpServer({ db: (ctx.db = openDatabase(":memory:")), config: ctx.config, logger: createLogger({ silent: true }), fetchImpl });
    await new Promise(resolve => ctx.server.listen(0, "127.0.0.1", resolve));
    ctx.base = `http://127.0.0.1:${ctx.server.address().port}`;
  });
  beforeEach(() => {
    ctx.db.exec("DELETE FROM invitations; DELETE FROM application_messages; DELETE FROM inbound_messages; DELETE FROM applications; DELETE FROM applicants; DELETE FROM listings; DELETE FROM email_connections; DELETE FROM landlords;");
    ctx.ids = seed(ctx.db);
    ctx.webhookCalls.length = 0;
    ctx.webhookStatus = 200;
  });
  after(() => new Promise(resolve => { ctx.server.close(resolve); ctx.db.close(); }));

  ctx.call = async (method, path, { token, body, contentType = "application/json" } = {}) => {
    const response = await fetch(ctx.base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": contentType } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  ctx.importAs = (who, payload) => ctx.call("POST", "/api/integrations/email/import", { token: ctx.ids[who].importToken, body: payload });
  return ctx;
}

describe("Import-API: Authentifizierung und Validierung", () => {
  const ctx = setup();

  test("ohne Token: 401", async () => {
    const res = await ctx.call("POST", "/api/integrations/email/import", { body: payloadFrom("SYNTHETIC-01-new-inquiry.eml") });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, "missing_token");
  });
  test("falsches Token: 401", async () => {
    const res = await ctx.call("POST", "/api/integrations/email/import", { token: "falsch", body: payloadFrom("SYNTHETIC-01-new-inquiry.eml") });
    assert.equal(res.status, 401);
  });
  test("Vermieter-Schlüssel gilt nicht für den Import", async () => {
    const res = await ctx.call("POST", "/api/integrations/email/import", { token: ctx.ids.A.apiKey, body: payloadFrom("SYNTHETIC-01-new-inquiry.eml") });
    assert.equal(res.status, 401);
  });
  test("Ping prüft die Verbindung", async () => {
    const res = await ctx.call("GET", "/api/integrations/email/ping", { token: ctx.ids.A.importToken });
    assert.deepEqual(res.body, { status: "ok", connectionId: ctx.ids.A.connectionId, provider: "imap" });
  });
  test("ungültiges JSON: 400", async () => {
    const res = await ctx.call("POST", "/api/integrations/email/import", { token: ctx.ids.A.importToken, body: "{kaputt" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_json");
  });
  test("falscher Content-Type: 415", async () => {
    const res = await ctx.call("POST", "/api/integrations/email/import", { token: ctx.ids.A.importToken, body: "x", contentType: "text/plain" });
    assert.equal(res.status, 415);
  });
  test("fehlende Pflichtfelder und unbekannte Felder werden abgelehnt, ohne Inhalte zurückzuspiegeln", async () => {
    const res = await ctx.importAs("A", { source: "kleinanzeigen", message: "", confidence: 2, telefon: "0170 000000" });
    assert.equal(res.status, 400);
    const fields = res.body.details.map(item => `${item.field}:${item.code}`);
    for (const expected of ["telefon:unknown_field", "providerMessageId:required", "message:required", "receivedAt:required", "confidence:must_be_between_0_and_1"]) {
      assert.ok(fields.includes(expected), expected);
    }
    assert.doesNotMatch(JSON.stringify(res.body), /0170/);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM inbound_messages").get().n, 0);
  });
  test("ungültige E-Mail und Nicht-HTTPS-Link werden abgelehnt", async () => {
    const res = await ctx.importAs("A", { ...payloadFrom("SYNTHETIC-01-new-inquiry.eml"), applicantEmail: "kein-email", listingUrl: "javascript:alert(1)" });
    assert.equal(res.status, 400);
  });
  test("getrennte Verbindung: 403", async () => {
    await ctx.call("POST", `/api/landlord/email-connections/${ctx.ids.A.connectionId}/disconnect`, { token: ctx.ids.A.apiKey });
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "connection_disconnected");
  });
});

describe("Import-API: fachliche Fälle", () => {
  const ctx = setup();

  test("neue Anfrage zu bekanntem Inserat: Vorgang in Phase Anfrage", async () => {
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "created");
    const app = ctx.db.prepare("SELECT * FROM applications WHERE id = ?").get(res.body.applicationId);
    assert.equal(app.phase, "inquiry");
    assert.equal(app.listing_id, ctx.ids.A.listingId);
    const messages = ctx.db.prepare("SELECT body FROM application_messages WHERE application_id = ?").all(app.id);
    assert.equal(messages.length, 1);
    assert.match(messages[0].body, /^Guten Tag,/);
  });

  test("doppelt empfangene Nachricht: duplicate, kein zweiter Datensatz", async () => {
    const first = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const second = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(second.status, 200);
    assert.equal(second.body.status, "duplicate");
    assert.equal(second.body.applicationId, first.body.applicationId);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM application_messages").get().n, 1);
  });

  test("parallele Zustellung derselben Nachricht legt nur einen Vorgang an", async () => {
    const payload = payloadFrom("SYNTHETIC-01-new-inquiry.eml");
    const results = await Promise.all([1, 2, 3].map(() => ctx.importAs("A", payload)));
    assert.deepEqual(results.map(r => r.body.status).sort(), ["created", "duplicate", "duplicate"]);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM applications").get().n, 1);
  });

  test("Antwort im bestehenden Verlauf wird dem Vorgang hinzugefügt", async () => {
    const first = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const reply = await ctx.importAs("A", payloadFrom("SYNTHETIC-03-reply-in-thread.eml"));
    assert.equal(reply.body.status, "message_added");
    assert.equal(reply.body.applicationId, first.body.applicationId);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM application_messages WHERE application_id = ?").get(first.body.applicationId).n, 2);
  });

  test("zweite Anfrage derselben Person zum selben Inserat: kein zweiter Vorgang", async () => {
    const first = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const second = await ctx.importAs("A", payloadFrom("SYNTHETIC-02-second-inquiry-same-person.eml"));
    assert.equal(second.body.status, "message_added");
    assert.equal(second.body.applicationId, first.body.applicationId);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM applicants").get().n, 1);
  });

  test("unbekanntes Inserat: Zuordnung erforderlich", async () => {
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-04-unknown-listing.eml"));
    assert.equal(res.status, 202);
    assert.equal(res.body.status, "assignment_required");
    assert.equal(res.body.reason, "listing_unknown");
    assert.ok(res.body.inboundMessageId);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM applications").get().n, 0);
  });

  test("mehrdeutige Inseratszuordnung: keine automatische Zuordnung", async () => {
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-09-ambiguous-listing.eml"));
    assert.equal(res.body.status, "assignment_required");
    assert.equal(res.body.reason, "listing_uncertain");
  });

  test("geringe Konfidenz: keine automatische Zuordnung", async () => {
    const res = await ctx.importAs("A", { ...payloadFrom("SYNTHETIC-01-new-inquiry.eml"), confidence: 0.5 });
    assert.equal(res.body.status, "assignment_required");
    assert.equal(res.body.reason, "low_confidence");
  });

  test("fehlender Name: Vorgang wird ohne erfundenen Namen angelegt", async () => {
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-07-missing-name.eml"));
    assert.equal(res.body.status, "created");
    const applicant = ctx.db.prepare("SELECT ap.name FROM applications a JOIN applicants ap ON ap.id = a.applicant_id WHERE a.id = ?").get(res.body.applicationId);
    assert.equal(applicant.name, null);
    const inbound = ctx.db.prepare("SELECT uncertain_fields FROM inbound_messages WHERE application_id = ?").get(res.body.applicationId);
    assert.ok(JSON.parse(inbound.uncertain_fields).includes("applicantName"));
  });

  test("fehlende E-Mail-Adresse: Vorgang wird angelegt, Einladung ist nicht möglich", async () => {
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-08-hidden-email.eml"));
    assert.equal(res.body.status, "created");
    const invite = await ctx.call("POST", `/api/landlord/applications/${res.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    assert.equal(invite.status, 409);
    assert.equal(invite.body.error, "applicant_email_missing");
  });

  test("Mandantentrennung: Vermieter B sieht Inserate von A nicht", async () => {
    const res = await ctx.importAs("B", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(res.body.status, "assignment_required");
    assert.equal(res.body.reason, "listing_unknown");
    const listA = await ctx.call("GET", "/api/landlord/applications", { token: ctx.ids.A.apiKey });
    assert.equal(listA.body.applications.length, 0);
    const pendingB = await ctx.call("GET", "/api/landlord/inbound-messages", { token: ctx.ids.B.apiKey });
    assert.equal(pendingB.body.inboundMessages.length, 1);
    const pendingA = await ctx.call("GET", "/api/landlord/inbound-messages", { token: ctx.ids.A.apiKey });
    assert.equal(pendingA.body.inboundMessages.length, 0);
  });

  test("gleiche Provider-Nachrichten-ID bei zwei Vermietern ist kein Duplikat", async () => {
    await ctx.importAs("B", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(res.body.status, "created");
  });

  test("Import löst keine Einladung aus", async () => {
    await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM invitations").get().n, 0);
    assert.equal(ctx.webhookCalls.length, 0);
  });
});

describe("Vermieter-Aktionen", () => {
  const ctx = setup();

  test("Vermieter ordnet eine unsichere Anfrage einem Inserat zu", async () => {
    const pending = await ctx.importAs("A", payloadFrom("SYNTHETIC-04-unknown-listing.eml"));
    const res = await ctx.call("POST", `/api/landlord/inbound-messages/${pending.body.inboundMessageId}/assign`, { token: ctx.ids.A.apiKey, body: { listingId: ctx.ids.A.secondListingId } });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "created");
    const again = await ctx.call("POST", `/api/landlord/inbound-messages/${pending.body.inboundMessageId}/assign`, { token: ctx.ids.A.apiKey, body: { listingId: ctx.ids.A.secondListingId } });
    assert.equal(again.status, 409);
    // Duplikat nach Zuordnung verweist auf den Vorgang.
    const dup = await ctx.importAs("A", payloadFrom("SYNTHETIC-04-unknown-listing.eml"));
    assert.equal(dup.body.status, "duplicate");
    assert.equal(dup.body.applicationId, res.body.applicationId);
  });

  test("Vermieter B kann Anfragen von A nicht zuordnen", async () => {
    const pending = await ctx.importAs("A", payloadFrom("SYNTHETIC-04-unknown-listing.eml"));
    const res = await ctx.call("POST", `/api/landlord/inbound-messages/${pending.body.inboundMessageId}/assign`, { token: ctx.ids.B.apiKey, body: { listingId: ctx.ids.A.listingId } });
    assert.equal(res.status, 404);
  });

  test("Einladung im deaktivierten Versandmodus: vorbereitet, nichts versendet", async () => {
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "prepared");
    assert.equal(res.body.deliveryMode, "disabled");
    assert.equal(ctx.webhookCalls.length, 0);
    const token = res.body.inviteUrl.split("/#einladung/")[1];
    const row = ctx.db.prepare("SELECT token_hash, expires_at FROM invitations WHERE id = ?").get(res.body.invitationId);
    assert.equal(row.token_hash, hashSecret(token));
    assert.notEqual(row.token_hash, token);
    const hours = (Date.parse(row.expires_at) - Date.now()) / 3600000;
    assert.ok(hours > 71 && hours <= 72);
    assert.equal((await ctx.call("GET", `/api/invitations/${token}`)).body.status, "valid");
    assert.equal((await ctx.call("GET", `/api/invitations/${"x".repeat(43)}`)).body.status, "invalid");
    const second = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    assert.equal(second.status, 409);
  });

  test("abgelaufene Einladung wird als abgelaufen erkannt", async () => {
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    ctx.db.prepare("UPDATE invitations SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), res.body.invitationId);
    const token = res.body.inviteUrl.split("/#einladung/")[1];
    assert.equal((await ctx.call("GET", `/api/invitations/${token}`)).body.status, "expired");
  });

  test("Vermieter B kann für A keine Einladung erstellen", async () => {
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.B.apiKey });
    assert.equal(res.status, 404);
  });

  test("Löschen entfernt Vorgang, Nachrichten, Rohdaten und Interessent", async () => {
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    const res = await ctx.call("DELETE", `/api/landlord/applications/${created.body.applicationId}`, { token: ctx.ids.A.apiKey });
    assert.equal(res.status, 200);
    for (const table of ["applications", "application_messages", "inbound_messages", "applicants", "invitations"]) {
      assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
    }
  });

  test("unsichere Anfrage kann gelöscht werden", async () => {
    const pending = await ctx.importAs("A", payloadFrom("SYNTHETIC-04-unknown-listing.eml"));
    const res = await ctx.call("DELETE", `/api/landlord/inbound-messages/${pending.body.inboundMessageId}`, { token: ctx.ids.A.apiKey });
    assert.equal(res.status, 200);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM inbound_messages").get().n, 0);
  });
});

describe("Einladungsversand im Testmodus", () => {
  const ctx = setup({ INVITATION_DELIVERY_MODE: "webhook", INVITATION_WEBHOOK_URL: "https://n8n.invalid/webhook/invite", INVITATION_TEST_RECIPIENT: "test-empfaenger@example.org" });

  test("Versand geht ausschließlich an die Testadresse", async () => {
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    assert.equal(res.body.status, "sent");
    assert.ok(res.body.sentAt);
    assert.equal(res.body.inviteUrl, undefined);
    assert.equal(ctx.webhookCalls.length, 1);
    assert.equal(ctx.webhookCalls[0].body.to, "test-empfaenger@example.org");
    assert.equal(ctx.webhookCalls[0].body.testMode, true);
    const row = ctx.db.prepare("SELECT status, sent_at FROM invitations").get();
    assert.equal(row.status, "sent");
  });

  test("Fehler beim Versand wird gespeichert", async () => {
    ctx.webhookStatus = 503;
    const created = await ctx.importAs("A", payloadFrom("SYNTHETIC-01-new-inquiry.eml"));
    const res = await ctx.call("POST", `/api/landlord/applications/${created.body.applicationId}/invitations`, { token: ctx.ids.A.apiKey });
    assert.equal(res.status, 502);
    assert.equal(ctx.db.prepare("SELECT last_error FROM invitations").get().last_error, "webhook_http_503");
  });
});

describe("Konfiguration und Sicherheit", () => {
  test("Webhook-Versand ohne Testadresse wird verweigert, solange echte Empfänger nicht freigegeben sind", () => {
    assert.throws(() => loadConfig({ INVITATION_DELIVERY_MODE: "webhook", INVITATION_WEBHOOK_URL: "https://x.invalid" }), /INVITATION_TEST_RECIPIENT/);
  });
  test("Standard: Versand deaktiviert", () => {
    assert.equal(loadConfig({}).invitationDeliveryMode, "disabled");
  });
  test("Zugangsdaten werden mit AES-256-GCM verschlüsselt", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const encrypted = encryptSecret("refresh-token-test", key);
    assert.doesNotMatch(encrypted, /refresh-token-test/);
    assert.equal(decryptSecret(encrypted, key), "refresh-token-test");
    assert.throws(() => decryptSecret(encrypted, Buffer.alloc(32, 8).toString("base64")));
  });
  test("Logs enthalten keine Personendaten", async () => {
    const lines = [];
    const db = openDatabase(":memory:");
    const ids = seed(db);
    const server = createHttpServer({ db, config: loadConfig({}), logger: createLogger({ sink: { log: l => lines.push(l), error: l => lines.push(l) } }) });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const payload = payloadFrom("SYNTHETIC-01-new-inquiry.eml");
    await fetch(`http://127.0.0.1:${server.address().port}/api/integrations/email/import`, { method: "POST", headers: { authorization: `Bearer ${ids.A.importToken}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    await new Promise(resolve => server.close(resolve));
    db.close();
    const log = lines.join("\n");
    assert.match(log, /email_import\.processed/);
    for (const secret of ["Testperson", "relay-a1b2c3d4", "Guten Tag", "Helle 2-Zimmer", ids.A.importToken]) assert.doesNotMatch(log, new RegExp(secret));
  });
});
