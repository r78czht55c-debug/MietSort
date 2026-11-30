// Minimaler .eml-Leser für Tests. Erzeugt dieselbe Struktur wie der n8n IMAP Trigger
// im Format "resolved" (mailparser): from/replyTo als { value: [{ address, name }] }.
import { readFileSync } from "node:fs";

function decodeQuotedPrintable(text) {
  const bytes = [];
  const input = text.replace(/=\r?\n/g, "");
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "=" && /^[0-9A-F]{2}$/i.test(input.slice(i + 1, i + 3))) {
      bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(input[i], "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeWords(value) {
  return value.replace(/=\?utf-8\?([QB])\?([^?]*)\?=/gi, (m, enc, data) => enc.toUpperCase() === "B"
    ? Buffer.from(data, "base64").toString("utf8")
    : decodeQuotedPrintable(data.replace(/_/g, " "))).replace(/\?=\s+=\?/g, "");
}

function parseHeaders(block) {
  const headers = {};
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = decodeWords(line.slice(index + 1).trim());
  }
  return headers;
}

function address(value) {
  if (!value) return undefined;
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  const entry = match ? { name: match[1].trim(), address: match[2].trim() } : { name: "", address: value.trim() };
  return { value: [entry], text: value };
}

function decodeBody(headers, body) {
  const encoding = (headers["content-transfer-encoding"] || "").toLowerCase();
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  if (encoding === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  return body;
}

function collectParts(headers, body, out) {
  const type = headers["content-type"] || "text/plain";
  const boundary = /boundary="?([^";]+)"?/i.exec(type);
  if (/^multipart\//i.test(type) && boundary) {
    const sections = body.split(`--${boundary[1]}`).slice(1);
    for (const section of sections) {
      if (section.startsWith("--")) break;
      const split = section.replace(/^\r?\n/, "").search(/\r?\n\r?\n/);
      const trimmed = section.replace(/^\r?\n/, "");
      collectParts(parseHeaders(trimmed.slice(0, split)), trimmed.slice(split).replace(/^\r?\n\r?\n/, ""), out);
    }
  } else if (/^text\/html/i.test(type)) {
    out.html = decodeBody(headers, body);
  } else if (/^text\/plain/i.test(type)) {
    out.text = decodeBody(headers, body);
  }
}

export function parseEml(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const headers = parseHeaders(raw.slice(0, split));
  const body = raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const parts = {};
  collectParts(headers, body, parts);
  return {
    messageId: headers["message-id"],
    inReplyTo: headers["in-reply-to"],
    references: headers.references ? headers.references.split(/\s+/) : undefined,
    date: headers.date ? new Date(headers.date).toISOString() : undefined,
    subject: headers.subject || "",
    from: address(headers.from),
    replyTo: address(headers["reply-to"]),
    to: address(headers.to),
    text: parts.text,
    html: parts.html
  };
}

export function loadFixture(name) {
  return parseEml(readFileSync(new URL(`../fixtures/kleinanzeigen/${name}`, import.meta.url), "utf8"));
}
