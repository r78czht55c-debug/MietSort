// Regelbasierter Parser für Kleinanzeigen-Benachrichtigungen (V1).
//
// WICHTIG: Dieser Parser wurde bisher NUR mit synthetischen Test-Fixtures geprüft
// (test/fixtures/kleinanzeigen/SYNTHETIC-*.eml). Alle Textmuster unten sind Annahmen
// über das Format echter Kleinanzeigen-Mails und müssen mit einer anonymisierten
// Originalmail (.eml) bestätigt werden, bevor der Parser produktiv genutzt wird.
//
// Der Bereich zwischen den Markierungen wird unverändert in die Code-Nodes des
// n8n-Workflows eingebettet (scripts/build-n8n-workflow.mjs). Er darf deshalb keine
// import-/require-Anweisungen enthalten.

// @n8n-embed-start
const PARSER_VERSION = "v1";

// Annahme: Benachrichtigungen kommen von diesen Domains (inkl. Subdomains).
const KLEINANZEIGEN_DOMAINS = ["kleinanzeigen.de", "ebay-kleinanzeigen.de"];

// Annahme: Betreffzeilen echter Anfragen.
const INQUIRY_SUBJECT = /(Nutzer-Anfrage|Anfrage zu deiner Anzeige|neue Nachricht|Nachricht zu deiner Anzeige|Antwort zu)/i;

// Systemmails von Kleinanzeigen, die keine Wohnungsanfrage sind.
const SYSTEM_SUBJECT = /(Anzeige ist (jetzt )?online|Anzeige (ist )?abgelaufen|Anzeige läuft bald ab|Passwort|Newsletter|Bewertung|Rechnung|Sicherheitshinweis|Konto|bestätige deine|Willkommen)/i;

const LISTING_URL = /https:\/\/(?:www\.)?(?:ebay-)?kleinanzeigen\.de\/s-anzeige\/[^\s<>"')\]]+/gi;
const CONVERSATION_URL = /https:\/\/(?:www\.)?(?:ebay-)?kleinanzeigen\.de\/m-nachrichten[^\s<>"')\]]*/i;
const LISTING_ID_TEXT = /Anzeigen(?:nummer|-?ID|-Nr\.?)\s*:?\s*(\d{6,12})/i;
const MESSAGE_START = /^\s*Nachricht(?: von\s+(.+?))?\s*:\s*$/im;
const FOOTER_START = /^\s*(Antworte direkt|Antworten kannst du|Schütze dich|Sicherheitshinweis|Dein Kleinanzeigen-Team|Viele Grüße,?\s*dein Kleinanzeigen|Du erhältst diese (E-Mail|Nachricht)|Impressum)/im;
const QUOTE_START = /^\s*(-{2,}\s*(Original|Ursprüngliche)\s*(Message|Nachricht)\s*-{0,}|-{3,}\s*Weitergeleitete Nachricht|Begin forwarded message:|Am .{4,80} schrieb .{1,120}:|On .{4,80} wrote:)\s*$/im;
const TRACKING_PARAM = /^(utm_[a-z]+|mc_[a-z]+|trk|trackingId|_hs[a-z]+|fbclid|gclid|ref|refid|campaign)$/i;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", euro: "€", ndash: "–", mdash: "—", bdquo: "„", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : match;
    }
    return ENTITIES[code] ?? match;
  });
}

function emailDomain(address) {
  const at = String(address || "").lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase().replace(/>$/, "");
}

function isKleinanzeigenDomain(domain) {
  return KLEINANZEIGEN_DOMAINS.some(base => domain === base || domain.endsWith(`.${base}`));
}

// Entfernt Tracking-Parameter, behält fachlich nötige Parameter (z. B. conversationId).
function stripTracking(url) {
  const [withoutHash] = String(url).split("#");
  const [base, query] = withoutHash.split("?");
  if (!query) return base;
  const kept = query.split("&").filter(part => part && !TRACKING_PARAM.test(part.split("=")[0]));
  return kept.length ? `${base}?${kept.join("&")}` : base;
}

function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<img[^>]*>/gi, "") // Tracking-Pixel und Bilder
    .replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (match, href, label) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return !text || text === href ? ` ${href} ` : `${text} ${href} `;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, ""));
}

function normalizeWhitespace(text) {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/ /g, " ")
    .split("\n").map(line => line.replace(/[ \t]+/g, " ").trimEnd()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Schritt 1: nur Metadaten und bekannte Merkmale prüfen. Private Mails anderer
// Absender werden nicht inhaltlich ausgewertet.
function prefilter(mail) {
  const domain = emailDomain(mail.fromAddress);
  if (!isKleinanzeigenDomain(domain)) return { relevant: false, reason: "sender_not_kleinanzeigen" };
  const subject = String(mail.subject || "");
  if (SYSTEM_SUBJECT.test(subject)) return { relevant: false, reason: "system_notification" };
  const subjectMatches = INQUIRY_SUBJECT.test(subject);
  const raw = `${mail.text || ""}\n${mail.html || ""}`;
  const hasListingMarker = /kleinanzeigen\.de\/s-anzeige\//i.test(raw) || LISTING_ID_TEXT.test(raw);
  if (!subjectMatches && !hasListingMarker) return { relevant: false, reason: "no_inquiry_markers" };
  return { relevant: true, reason: subjectMatches ? "subject_and_sender" : "listing_marker_and_sender" };
}

// Text der Mail (Textteil bevorzugt, sonst aus HTML) ohne Tracking-Parameter.
function bodyText(mail) {
  const source = mail.text && String(mail.text).trim() ? String(mail.text) : htmlToText(mail.html || "");
  return normalizeWhitespace(source).replace(/https?:\/\/[^\s<>"')\]]+/g, url => stripTracking(url));
}

// Schritt 2: HTML, Tracking, Zitate und Signaturen entfernen.
function cleanBody(mail) {
  let text = bodyText(mail);
  const quote = QUOTE_START.exec(text);
  if (quote) text = text.slice(0, quote.index);
  text = text.split("\n").filter(line => !/^\s*>/.test(line)).join("\n");
  const signature = /^-- ?$/m.exec(text);
  if (signature) text = text.slice(0, signature.index);
  return normalizeWhitespace(text);
}

function listingIdFromUrl(url) {
  const match = /\/s-anzeige\/(?:[^/?#]+\/)?(\d{6,12})(?:[-/?#]|$)/i.exec(url);
  return match ? match[1] : null;
}

function nameFromDisplayName(displayName) {
  const match = /^\s*"?(.+?)"?\s+(?:über|via)\s+(?:eBay\s+)?Kleinanzeigen\s*$/i.exec(String(displayName || ""));
  return match ? match[1].trim() : null;
}

// Schritt 3: Felder extrahieren. Nicht gefundene Werte bleiben null.
function extract(mail) {
  const cleaned = cleanBody(mail);
  // Links des Kleinanzeigen-Fußbereichs können nach einem Zitat stehen.
  const full = bodyText(mail);
  const uncertain = new Set();
  const signals = {};

  // Inserat
  const listingUrls = [...new Set((cleaned.match(LISTING_URL) || full.match(LISTING_URL) || []).map(stripTracking))];
  const idsFromUrls = [...new Set(listingUrls.map(listingIdFromUrl).filter(Boolean))];
  const idFromText = (LISTING_ID_TEXT.exec(cleaned) || [])[1] || null;
  const candidateIds = [...new Set([...idsFromUrls, ...(idFromText ? [idFromText] : [])])];
  let listingId = candidateIds[0] || null;
  if (candidateIds.length > 1) {
    // Mehrdeutig: kein automatisches Zuordnen.
    uncertain.add("listingId");
    signals.listingAmbiguous = true;
  }
  const listingUrl = listingUrls.find(url => listingIdFromUrl(url) === listingId) || listingUrls[0] || null;
  if (listingId && !idsFromUrls.length) uncertain.add("listingUrl");

  let listingTitle = null;
  const quoted = /[„"“»]([^„"“”»«]{3,200})[“"”«]/.exec(String(mail.subject || ""));
  if (quoted) listingTitle = quoted[1].trim();
  else {
    const fromBody = /^\s*Anzeige\s*:\s*(.{3,200})$/im.exec(cleaned);
    if (fromBody) listingTitle = fromBody[1].trim();
  }
  if (!listingTitle) uncertain.add("listingTitle");

  // Nachricht: Originaltext zwischen Startmarker und Fußbereich, ohne Zusammenfassung.
  let message = null;
  let nameFromBody = null;
  const start = MESSAGE_START.exec(cleaned);
  if (start) {
    nameFromBody = start[1] ? start[1].trim() : null;
    const rest = cleaned.slice(start.index + start[0].length);
    const footer = FOOTER_START.exec(rest);
    message = normalizeWhitespace(footer ? rest.slice(0, footer.index) : rest) || null;
    if (!footer) uncertain.add("message");
    signals.messageMarker = true;
  } else {
    const footer = FOOTER_START.exec(cleaned);
    message = normalizeWhitespace(footer ? cleaned.slice(0, footer.index) : cleaned) || null;
    uncertain.add("message");
  }

  // Interessent
  const applicantName = nameFromDisplayName(mail.replyToName) || nameFromDisplayName(mail.fromName) || nameFromBody || null;
  if (!applicantName) uncertain.add("applicantName");

  const replyAddress = String(mail.replyToAddress || mail.fromAddress || "").trim().toLowerCase() || null;
  let applicantEmail = null;
  if (replyAddress && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyAddress)) {
    const domain = emailDomain(replyAddress);
    if (isKleinanzeigenDomain(domain)) {
      // Verdeckte Weiterleitungsadresse von Kleinanzeigen: nutzbar zum Antworten,
      // aber nicht die echte Adresse der Person.
      if (/^(noreply|no-reply|nicht-antworten|info|service)@/.test(replyAddress)) applicantEmail = null;
      else applicantEmail = replyAddress;
      uncertain.add("applicantEmail");
    } else {
      applicantEmail = replyAddress;
    }
  } else {
    uncertain.add("applicantEmail");
  }

  // Verlauf
  const conversationMatch = CONVERSATION_URL.exec(cleaned) || CONVERSATION_URL.exec(full);
  const conversationUrl = conversationMatch ? stripTracking(conversationMatch[0]) : null;
  const conversationId = conversationUrl ? (/[?&]conversationId=([A-Za-z0-9_-]+)/.exec(conversationUrl) || [])[1] || null : null;
  const headerThread = mail.threadRootId || null;
  const threadId = conversationId ? `kleinanzeigen:${conversationId}` : (headerThread ? `mail:${headerThread}` : null);

  const receivedDate = mail.receivedAt ? new Date(mail.receivedAt) : null;
  const receivedAt = receivedDate && !Number.isNaN(receivedDate.getTime()) ? receivedDate.toISOString() : null;

  // Erkennungssicherheit: nachvollziehbare Summe fester Gewichte.
  const weights = [
    [isKleinanzeigenDomain(emailDomain(mail.fromAddress)), 0.2],
    [INQUIRY_SUBJECT.test(String(mail.subject || "")), 0.1],
    [Boolean(listingId) && !signals.listingAmbiguous, 0.25],
    [Boolean(listingUrl), 0.1],
    [Boolean(signals.messageMarker) && Boolean(message), 0.2],
    [Boolean(applicantName), 0.1],
    [Boolean(conversationUrl), 0.05]
  ];
  const confidence = Math.round(weights.reduce((sum, [ok, weight]) => sum + (ok ? weight : 0), 0) * 100) / 100;

  const payload = {
    source: "kleinanzeigen",
    providerMessageId: mail.providerMessageId || null,
    threadId,
    listingId,
    listingTitle,
    listingUrl,
    applicantName,
    applicantEmail,
    message,
    receivedAt,
    conversationUrl,
    confidence,
    parserVersion: PARSER_VERSION,
    uncertainFields: [...uncertain].sort()
  };
  return payload;
}

// Schritt 4: Mindestfelder prüfen. Fehlende Pflichtfelder gehen in die manuelle Prüfung.
function checkRequired(payload) {
  const missing = ["providerMessageId", "message", "receivedAt"].filter(field => !payload[field]);
  return { ok: missing.length === 0, missing };
}

// Provider-Adapter: n8n IMAP Email Trigger (Format "resolved", basiert auf mailparser).
// Weitere Provider (Gmail, Outlook) erhalten einen eigenen Adapter mit gleicher Ausgabe.
function fromImapResolved(json) {
  const first = value => (value && Array.isArray(value.value) && value.value[0]) || {};
  const references = Array.isArray(json.references) ? json.references : String(json.references || "").split(/\s+/).filter(Boolean);
  const messageId = json.messageId || null;
  return {
    provider: "imap",
    providerMessageId: messageId,
    threadRootId: references[0] || json.inReplyTo || messageId,
    fromAddress: first(json.from).address || null,
    fromName: first(json.from).name || null,
    replyToAddress: first(json.replyTo).address || null,
    replyToName: first(json.replyTo).name || null,
    subject: json.subject || "",
    text: json.text || "",
    html: json.html || "",
    receivedAt: json.date || null
  };
}
// @n8n-embed-end

export { PARSER_VERSION, checkRequired, cleanBody, extract, fromImapResolved, htmlToText, prefilter, stripTracking };
