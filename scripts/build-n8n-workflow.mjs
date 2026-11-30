// Erzeugt den importierbaren n8n-Workflow aus dem getesteten Parser.
// Aufruf: npm run build:n8n
// Die JSON-Datei nicht von Hand bearbeiten, sondern hier oder im Parser ändern.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKFLOW_PATH = join(root, "n8n/workflows/kleinanzeigen-email-intake.json");
const PARSER_PATH = join(root, "n8n/parser/kleinanzeigen-parser.js");

export function parserLibrary() {
  const source = readFileSync(PARSER_PATH, "utf8");
  const match = /\/\/ @n8n-embed-start\n([\s\S]*?)\/\/ @n8n-embed-end/.exec(source);
  if (!match) throw new Error("Einbettungsmarkierungen im Parser fehlen.");
  return match[1].trim();
}

const nodeId = name => {
  const hex = createHash("sha256").update(`mietsort:${name}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const code = (name, position, body) => ({
  parameters: {
    jsCode: `// Generiert aus n8n/parser/kleinanzeigen-parser.js – nicht hier bearbeiten.\n${parserLibrary()}\n\n// --- Schritt ---\n${body}`
  },
  id: nodeId(name),
  name,
  type: "n8n-nodes-base.code",
  typeVersion: 2,
  position
});

const ifNode = (name, position, leftValue) => ({
  parameters: {
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "strict" },
      conditions: [{
        id: nodeId(`${name}:condition`),
        leftValue,
        rightValue: true,
        operator: { type: "boolean", operation: "true", singleValue: true }
      }],
      combinator: "and"
    },
    options: {}
  },
  id: nodeId(name),
  name,
  type: "n8n-nodes-base.if",
  typeVersion: 2,
  position
});

const N = {
  trigger: "IMAP: Testpostfach",
  adapter: "Adapter IMAP → Standardformat",
  prefilter: "Vorfilter (nur Metadaten)",
  isRelevant: "Kleinanzeigen-Anfrage?",
  ignore: "Ignorieren (nicht verarbeitet)",
  extract: "Bereinigen, Extrahieren, Konfidenz",
  hasRequired: "Mindestfelder vorhanden?",
  missing: "Fehlende Pflichtfelder",
  api: "MietSort: Anfrage importieren",
  logOk: "Ergebnis protokollieren",
  apiError: "API-Fehler aufbereiten",
  stop: "Fehlerstatus: manuelle Prüfung",
  note: "Hinweis Prototyp"
};

export function buildWorkflow() {
  const nodes = [
    {
      parameters: {
        content: "## MietSort – Kleinanzeigen-Import (PROTOTYP)\n\n- Parser bisher nur mit **synthetischen Fixtures** geprüft, nicht mit einer echten Kleinanzeigen-Mail.\n- Postfach-Zugang nur über n8n-Credentials, nie im Workflow speichern.\n- Weitere Provider (Gmail, Outlook): eigenen Trigger + Adapter-Node ergänzen, der dasselbe Standardformat liefert, und an „Vorfilter“ anschließen.\n- Erfolgreiche Ausführungen werden nicht gespeichert (Datenminimierung).\n- Es werden **keine** Einladungen versendet. Das entscheidet der Vermieter in MietSort.",
        height: 300,
        width: 520
      },
      id: nodeId(N.note),
      name: N.note,
      type: "n8n-nodes-base.stickyNote",
      typeVersion: 1,
      position: [-80, -360]
    },
    {
      parameters: {
        mailbox: "INBOX",
        postProcessAction: "nothing",
        format: "resolved",
        downloadAttachments: false,
        options: {
          // Serverseitige IMAP-Suche: nur ungelesene Mails von Kleinanzeigen werden überhaupt abgerufen.
          customEmailConfig: "[\"UNSEEN\", [\"FROM\", \"kleinanzeigen.de\"]]",
          forceReconnect: 60
        }
      },
      id: nodeId(N.trigger),
      name: N.trigger,
      type: "n8n-nodes-base.emailReadImap",
      typeVersion: 2,
      position: [0, 0],
      credentials: { imap: { id: "REPLACE_WITH_N8N_CREDENTIAL", name: "MietSort Testpostfach (IMAP)" } }
    },
    code(N.adapter, [220, 0],
      "// Nur benötigte Felder übernehmen; Anhänge und übrige Header werden verworfen.\nreturn $input.all().map(item => ({ json: { mail: fromImapResolved(item.json) } }));"),
    code(N.prefilter, [440, 0],
      "return $input.all().map(item => ({ json: { mail: item.json.mail, filter: prefilter(item.json.mail) } }));"),
    ifNode(N.isRelevant, [660, 0], "={{ $json.filter.relevant }}"),
    {
      parameters: {},
      id: nodeId(N.ignore),
      name: N.ignore,
      type: "n8n-nodes-base.noOp",
      typeVersion: 1,
      position: [880, 180]
    },
    code(N.extract, [880, -20],
      "// Ab hier wird nur noch das strukturierte Objekt weitergegeben, nicht die Rohmail.\nreturn $input.all().map(item => {\n  const payload = extract(item.json.mail);\n  return { json: { payload, check: checkRequired(payload) } };\n});"),
    ifNode(N.hasRequired, [1100, -20], "={{ $json.check.ok }}"),
    code(N.missing, [1320, 160],
      "return $input.all().map(item => ({ json: {\n  error: 'required_fields_missing',\n  missing: item.json.check.missing,\n  providerMessageId: item.json.payload.providerMessageId || null,\n  parserVersion: item.json.payload.parserVersion\n} }));"),
    {
      parameters: {
        method: "POST",
        url: "={{ $env.MIETSORT_API_BASE_URL }}/api/integrations/email/import",
        authentication: "genericCredentialType",
        genericAuthType: "httpHeaderAuth",
        sendBody: true,
        specifyBody: "json",
        jsonBody: "={{ JSON.stringify($json.payload) }}",
        options: { timeout: 15000 }
      },
      id: nodeId(N.api),
      name: N.api,
      type: "n8n-nodes-base.httpRequest",
      typeVersion: 4.2,
      position: [1320, -40],
      retryOnFail: true,
      maxTries: 3,
      waitBetweenTries: 5000,
      onError: "continueErrorOutput",
      credentials: { httpHeaderAuth: { id: "REPLACE_WITH_N8N_CREDENTIAL", name: "MietSort Import-Token" } }
    },
    code(N.logOk, [1560, -140],
      "// Nur technische Kennungen, keine Personendaten.\nreturn $input.all().map(item => ({ json: {\n  status: item.json.status,\n  applicationId: item.json.applicationId || null,\n  inboundMessageId: item.json.inboundMessageId || null,\n  reason: item.json.reason || null\n} }));"),
    code(N.apiError, [1560, 60],
      "return $input.all().map((item, index) => {\n  const raw = item.json.error;\n  const err = typeof raw === 'string' ? { message: raw } : (raw || {});\n  let providerMessageId = null;\n  try { providerMessageId = $('" + N.extract + "').itemMatching(index).json.payload.providerMessageId; } catch (e) {}\n  return { json: {\n    error: 'mietsort_api_error',\n    httpCode: err.httpCode || err.status || null,\n    message: String(err.message || 'unknown').slice(0, 200),\n    providerMessageId\n  } };\n});"),
    {
      parameters: {
        errorMessage: "={{ 'MietSort-Import fehlgeschlagen: ' + $json.error + ' (providerMessageId: ' + ($json.providerMessageId || 'unbekannt') + ')' }}"
      },
      id: nodeId(N.stop),
      name: N.stop,
      type: "n8n-nodes-base.stopAndError",
      typeVersion: 1,
      position: [1800, 120]
    }
  ];

  const main = (...targets) => ({ main: targets.map(list => list.map(node => ({ node, type: "main", index: 0 }))) });
  const connections = {
    [N.trigger]: main([N.adapter]),
    [N.adapter]: main([N.prefilter]),
    [N.prefilter]: main([N.isRelevant]),
    [N.isRelevant]: main([N.extract], [N.ignore]),
    [N.extract]: main([N.hasRequired]),
    [N.hasRequired]: main([N.api], [N.missing]),
    [N.missing]: main([N.stop]),
    [N.api]: main([N.logOk], [N.apiError]),
    [N.apiError]: main([N.stop])
  };

  return {
    name: "MietSort – Kleinanzeigen-Anfragen importieren (Prototyp)",
    nodes,
    connections,
    active: false,
    settings: {
      executionOrder: "v1",
      saveDataSuccessExecution: "none",
      saveDataErrorExecution: "all",
      saveManualExecutions: false,
      saveExecutionProgress: false,
      callerPolicy: "workflowsFromSameOwner"
    },
    pinData: {},
    meta: { templateCredsSetupCompleted: false },
    tags: []
  };
}

export function renderWorkflow() {
  return `${JSON.stringify(buildWorkflow(), null, 2)}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(WORKFLOW_PATH, renderWorkflow());
  console.log(`Workflow geschrieben: ${WORKFLOW_PATH}`);
}
