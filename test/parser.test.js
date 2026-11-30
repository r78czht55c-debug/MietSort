// Parser-Tests auf Basis SYNTHETISCHER Fixtures. Sie prüfen das angenommene Format,
// nicht echte Kleinanzeigen-Mails (siehe test/fixtures/kleinanzeigen/README.md).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkRequired, cleanBody, extract, fromImapResolved, htmlToText, prefilter, stripTracking } from "../n8n/parser/kleinanzeigen-parser.js";
import { loadFixture } from "./helpers/eml.js";

const mail = name => fromImapResolved(loadFixture(name));

describe("Vorfilter (nur Metadaten)", () => {
  test("erkennt eine Kleinanzeigen-Anfrage", () => {
    assert.equal(prefilter(mail("SYNTHETIC-01-new-inquiry.eml")).relevant, true);
  });
  test("ignoriert Kleinanzeigen-Systemmails", () => {
    assert.deepEqual(prefilter(mail("SYNTHETIC-05-system-notification.eml")), { relevant: false, reason: "system_notification" });
  });
  test("wertet private Mails fremder Absender nicht inhaltlich aus", () => {
    // Betreff und Text enthalten Kleinanzeigen-Merkmale, der Absender aber nicht.
    assert.deepEqual(prefilter(mail("SYNTHETIC-06-private-mail.eml")), { relevant: false, reason: "sender_not_kleinanzeigen" });
  });
  test("akzeptiert keine Domain, die nur so ähnlich heißt", () => {
    assert.equal(prefilter({ fromAddress: "x@kleinanzeigen.de.example.org", subject: "Nutzer-Anfrage" }).relevant, false);
    assert.equal(prefilter({ fromAddress: "x@fake-kleinanzeigen.de", subject: "Nutzer-Anfrage" }).relevant, false);
  });
});

describe("Bereinigung", () => {
  test("entfernt Tracking-Parameter, behält conversationId", () => {
    assert.equal(stripTracking("https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=a1&utm_source=email&fbclid=x"),
      "https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=a1");
  });
  test("entfernt HTML, Styles und Tracking-Pixel", () => {
    const text = htmlToText('<style>p{}</style><p>Hallo&nbsp;Welt</p><img src="https://t.example/p.gif">');
    assert.match(text, /Hallo Welt/);
    assert.doesNotMatch(text, /p\{\}|gif/);
  });
  test("entfernt zitierte Vorgängernachrichten", () => {
    const cleaned = cleanBody(mail("SYNTHETIC-03-reply-in-thread.eml"));
    assert.doesNotMatch(cleaned, /wie wäre Donnerstag/);
  });
  test("entfernt Signaturen", () => {
    assert.equal(cleanBody({ text: "Nachricht:\nHallo\n-- \nSignatur mit Telefonnummer" }), "Nachricht:\nHallo");
  });
});

describe("Extraktion", () => {
  test("neue Anfrage: alle Felder, Originaltext unverändert", () => {
    const payload = extract(mail("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(payload.source, "kleinanzeigen");
    assert.equal(payload.providerMessageId, "<synthetic-0001@mail.kleinanzeigen.de>");
    assert.equal(payload.listingId, "2901234567");
    assert.equal(payload.listingTitle, "Helle 2-Zimmer-Wohnung mit Balkon");
    assert.equal(payload.listingUrl, "https://www.kleinanzeigen.de/s-anzeige/helle-2-zimmer-wohnung-mit-balkon/2901234567-203-3331");
    assert.equal(payload.applicantName, "Testperson Eins");
    assert.equal(payload.threadId, "kleinanzeigen:conv-0001");
    assert.equal(payload.conversationUrl, "https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=conv-0001");
    assert.equal(payload.receivedAt, "2026-11-30T08:15:00.000Z");
    assert.equal(payload.parserVersion, "v1");
    assert.equal(payload.confidence, 1);
    assert.match(payload.message, /^Guten Tag,\n\nich interessiere mich für die Wohnung und würde gern einen Besichtigungstermin vereinbaren\./);
    assert.doesNotMatch(payload.message, /Schütze dich|Antworte direkt|utm_/);
  });
  test("verdeckte Kleinanzeigen-Adresse wird als unsicher markiert", () => {
    const payload = extract(mail("SYNTHETIC-01-new-inquiry.eml"));
    assert.equal(payload.applicantEmail, "relay-a1b2c3d4@mail.kleinanzeigen.de");
    assert.ok(payload.uncertainFields.includes("applicantEmail"));
  });
  test("HTML-only-Mail wird gelesen", () => {
    const payload = extract(mail("SYNTHETIC-04-unknown-listing.eml"));
    assert.equal(payload.listingId, "2909999999");
    assert.equal(payload.message, "Hallo, ist die Wohnung noch verfügbar?\nGruß, Testperson Zwei");
    assert.equal(payload.conversationUrl, "https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=conv-0004");
  });
  test("Antwort im Verlauf behält die Verlaufs-ID", () => {
    const payload = extract(mail("SYNTHETIC-03-reply-in-thread.eml"));
    assert.equal(payload.threadId, "kleinanzeigen:conv-0001");
    assert.equal(payload.message, "Danke für die schnelle Antwort, Donnerstag 17 Uhr passt mir.");
  });
  test("fehlender Name wird nicht erfunden", () => {
    const payload = extract(mail("SYNTHETIC-07-missing-name.eml"));
    assert.equal(payload.applicantName, null);
    assert.ok(payload.uncertainFields.includes("applicantName"));
    assert.ok(payload.confidence < 1);
  });
  test("fehlende E-Mail-Adresse bleibt leer", () => {
    const payload = extract(mail("SYNTHETIC-08-hidden-email.eml"));
    assert.equal(payload.applicantEmail, null);
    assert.equal(payload.applicantName, "Testperson Drei");
    assert.ok(payload.uncertainFields.includes("applicantEmail"));
  });
  test("mehrdeutige Anzeigen-ID wird als unsicher markiert und senkt die Konfidenz", () => {
    const payload = extract(mail("SYNTHETIC-09-ambiguous-listing.eml"));
    assert.ok(payload.uncertainFields.includes("listingId"));
    assert.ok(payload.confidence < 0.8);
  });
  test("leere Mail: keine erfundenen Werte, Pflichtfeldprüfung schlägt an", () => {
    const payload = extract({ fromAddress: "noreply@kleinanzeigen.de", subject: "Nutzer-Anfrage", text: "" });
    for (const field of ["providerMessageId", "listingId", "listingTitle", "listingUrl", "applicantName", "applicantEmail", "message", "receivedAt", "conversationUrl"]) {
      assert.equal(payload[field], null, field);
    }
    assert.deepEqual(checkRequired(payload), { ok: false, missing: ["providerMessageId", "message", "receivedAt"] });
  });
});
