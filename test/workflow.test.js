import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderWorkflow, WORKFLOW_PATH } from "../scripts/build-n8n-workflow.mjs";

const workflow = JSON.parse(readFileSync(WORKFLOW_PATH, "utf8"));
const node = name => workflow.nodes.find(item => item.name === name);

test("Workflow-Datei ist aktuell (npm run build:n8n)", () => {
  assert.equal(readFileSync(WORKFLOW_PATH, "utf8"), renderWorkflow());
});

test("Workflow enthält keine Secrets und ist inaktiv", () => {
  const text = JSON.stringify(workflow);
  assert.equal(workflow.active, false);
  assert.doesNotMatch(text, /password|Bearer [A-Za-z0-9_-]{10,}|apiKey"\s*:/i);
  for (const item of workflow.nodes.filter(entry => entry.credentials)) {
    for (const credential of Object.values(item.credentials)) assert.equal(credential.id, "REPLACE_WITH_N8N_CREDENTIAL");
  }
});

test("Code-Nodes sind gültiges JavaScript", () => {
  for (const item of workflow.nodes.filter(entry => entry.type === "n8n-nodes-base.code")) {
    assert.doesNotThrow(() => new Function("$input", "$", item.parameters.jsCode), item.name);
  }
});

test("Code-Nodes laufen mit n8n-ähnlichen Eingaben", () => {
  const run = (name, items) => new Function("$input", "$", node(name).parameters.jsCode)({ all: () => items }, () => ({ itemMatching: () => ({ json: { payload: { providerMessageId: "<x>" } } }) }));
  const [adapted] = run("Adapter IMAP → Standardformat", [{ json: { messageId: "<a@b>", from: { value: [{ address: "relay-1@mail.kleinanzeigen.de", name: "Test über Kleinanzeigen" }] }, subject: "Nutzer-Anfrage zu deiner Anzeige „X“", text: "Anzeigennummer: 123456789\nNachricht von Test:\nHallo\n", date: "2026-11-30T10:00:00.000Z", attachments: [{}] } }]);
  assert.equal(adapted.json.mail.attachments, undefined);
  const [filtered] = run("Vorfilter (nur Metadaten)", [adapted]);
  assert.equal(filtered.json.filter.relevant, true);
  const [extracted] = run("Bereinigen, Extrahieren, Konfidenz", [filtered]);
  assert.equal(extracted.json.check.ok, true);
  assert.equal(extracted.json.mail, undefined);
  const [error] = run("API-Fehler aufbereiten", [{ json: { error: { message: "Service unavailable", httpCode: "503" } } }]);
  assert.deepEqual(error.json, { error: "mietsort_api_error", httpCode: "503", message: "Service unavailable", providerMessageId: "<x>" });
});

test("API-Aufruf mit Wiederholung und Fehlerausgang", () => {
  const api = node("MietSort: Anfrage importieren");
  assert.equal(api.retryOnFail, true);
  assert.ok(api.maxTries >= 2);
  assert.equal(api.onError, "continueErrorOutput");
  assert.equal(api.parameters.genericAuthType, "httpHeaderAuth");
  assert.deepEqual(workflow.connections["MietSort: Anfrage importieren"].main[1], [{ node: "API-Fehler aufbereiten", type: "main", index: 0 }]);
  assert.equal(workflow.connections["API-Fehler aufbereiten"].main[0][0].node, "Fehlerstatus: manuelle Prüfung");
  assert.equal(workflow.connections["Fehlende Pflichtfelder"].main[0][0].node, "Fehlerstatus: manuelle Prüfung");
});

test("Datenminimierung: erfolgreiche Ausführungen werden nicht gespeichert, IMAP filtert serverseitig", () => {
  assert.equal(workflow.settings.saveDataSuccessExecution, "none");
  assert.match(node("IMAP: Testpostfach").parameters.options.customEmailConfig, /FROM.*kleinanzeigen\.de/);
  assert.equal(node("IMAP: Testpostfach").parameters.postProcessAction, "nothing");
  assert.equal(node("IMAP: Testpostfach").parameters.downloadAttachments, false);
});
