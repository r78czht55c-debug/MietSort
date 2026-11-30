# Kleinanzeigen-Anfragen per n8n importieren (Prototyp)

> **Status: technischer Prototyp.** Der Kleinanzeigen-Parser ist bisher **nur mit
> synthetischen Test-Fixtures** geprüft. Es lag keine echte (anonymisierte)
> Kleinanzeigen-Mail vor. Die Erkennung echter Mails ist damit **nicht belegt**.
> Vor einem Einsatz mit echten Postfächern siehe „Zu prüfende Annahmen“.

## 1. Bestandsaufnahme

Vorhanden vor dieser Änderung:

- Statischer Frontend-Prototyp in `dist/` (HTML/CSS/JS, kein Build), Rollen Vermieter/Mieter
  nur clientseitig, Daten nur im `localStorage`.
- Bewerbungsphasen im Frontend: `inquiry` (Anfrage), `viewing`, `interest`, `selection`, `decision`.
- Kein Backend, keine Datenbank, keine API, keine Anmeldung, keine Tests.

Für die Anbindung fehlte daher die komplette Serverseite. Ergänzt wurde eine **schlanke
API ohne externe Abhängigkeiten** (Node.js ≥ 22.13, eingebautes `node:sqlite`, `node:test`),
die die Phasen-IDs des Frontends übernimmt. Das Frontend und das Design wurden **nicht**
verändert; die Vermieter-Aktionen (Zuordnung korrigieren, „Zu MietSort einladen“) gibt es
vorerst nur als API (siehe offene Punkte).

| Bereich | Datei |
| --- | --- |
| n8n-Workflow (importierbar) | `n8n/workflows/kleinanzeigen-email-intake.json` |
| Parser (Quelle, wird in den Workflow eingebettet) | `n8n/parser/kleinanzeigen-parser.js` |
| Workflow-Generator | `scripts/build-n8n-workflow.mjs` (`npm run build:n8n`) |
| API-Server | `server/index.js`, `server/src/*.js` |
| Datenbankschema | `server/src/db.js` |
| Verwaltungs-CLI (Prototyp) | `server/cli.js` (`npm run admin -- …`) |
| Tests und Fixtures | `test/*.test.js`, `test/fixtures/kleinanzeigen/` |
| Konfiguration | `.env.example` |

## 2. Datenfluss

```
Postfach (IMAP)                         n8n (verarbeitet, speichert nicht)                MietSort-API (speichert)
──────────────                          ───────────────────────────────────               ───────────────────────
Neue Mail ─► IMAP-Suche: UNSEEN + FROM kleinanzeigen.de  (serverseitig, Rest wird nie abgerufen)
              │
              ▼
          Adapter IMAP → Standardformat   (nur benötigte Felder, keine Anhänge)
              │
              ▼
          Vorfilter: nur Metadaten        Absenderdomain, Betreff, Systemmail?, Anzeigen-ID/Link
              │ nein ─► ignorieren (keine weitere Verarbeitung)
              ▼ ja
          Bereinigen + Extrahieren        HTML, Tracking, Zitate, Signatur entfernen;
          + Konfidenz                     Felder per Regex; unsichere Felder markieren
              │
          Mindestfelder? ── nein ─► Fehlerstatus (Ausführung schlägt fehl → manuelle Prüfung)
              ▼ ja
          POST /api/integrations/email/import  (Bearer-Import-Token, 3 Versuche)
              │ Fehler ─► Fehlerstatus (nur technische Kennungen im Fehlertext)
              ▼                                                  ──►  Duplikatprüfung (providerMessageId)
          Ergebnis protokollieren (nur IDs/Status)                    Verlauf? → Nachricht anhängen
                                                                      Inserat sicher? → Vorgang „Anfrage“
                                                                      sonst → „Zuordnung erforderlich“
Vermieter ─► Zuordnung korrigieren / „Zu MietSort einladen“ ─► Einladungs-Token (72 h) ─► Versand (Standard: aus)
```

### Import-Payload

```json
{
  "source": "kleinanzeigen",
  "providerMessageId": "<…@mail.kleinanzeigen.de>",
  "threadId": "kleinanzeigen:<conversationId> | mail:<Message-ID der ersten Mail> | null",
  "listingId": "2901234567 | null",
  "listingTitle": "… | null",
  "listingUrl": "https://www.kleinanzeigen.de/s-anzeige/… | null",
  "applicantName": "… | null",
  "applicantEmail": "… | null",
  "message": "Originaltext ohne Kleinanzeigen-Rahmen",
  "receivedAt": "2026-11-30T08:15:00.000Z",
  "conversationUrl": "https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=… | null",
  "confidence": 0.9,
  "parserVersion": "v1",
  "uncertainFields": ["applicantEmail"]
}
```

Abweichend von der Vorlage stehen nicht gefundene Werte als `null` statt `""` (leere
Strings werden von der API ebenfalls als „nicht vorhanden“ behandelt). `uncertainFields`
ist ergänzt, damit unsichere Werte gekennzeichnet sind. Unbekannte Felder lehnt die API ab.

### Antworten der Import-API

| HTTP | `status` | Bedeutung |
| --- | --- | --- |
| 201 | `created` | neuer Vorgang in Phase `inquiry` (`applicationId`) |
| 200 | `message_added` | Nachricht zu bestehendem Vorgang (gleicher Verlauf oder gleiche Person + gleiches Inserat) |
| 200 | `duplicate` | `providerMessageId` war schon da; nichts Neues angelegt |
| 202 | `assignment_required` | „Zuordnung erforderlich“ (`inboundMessageId`, `reason`: `listing_id_missing`, `listing_uncertain`, `low_confidence`, `listing_unknown`) |
| 400 | `error` / `validation_failed` | Payload ungültig (nur Feldnamen und Fehlercodes, keine Inhalte) |
| 401/403 | `error` | Token fehlt/falsch bzw. Verbindung getrennt |

### Erkennungssicherheit (`confidence`)

Feste, nachvollziehbare Gewichte (Summe 1,0): Absenderdomain 0,2 · Betreffmuster 0,1 ·
eindeutige Anzeigen-ID 0,25 · Inseratslink 0,1 · Nachricht über Startmarker gefunden 0,2 ·
Name 0,1 · Link zur Unterhaltung 0,05. Automatische Zuordnung nur, wenn die Anzeigen-ID
eindeutig ist, nicht als unsicher markiert ist, das Inserat beim Vermieter existiert und
`confidence ≥ IMPORT_MIN_ASSIGN_CONFIDENCE` (Standard 0,8). Die Konfidenz bewertet **nur die
Erkennung der Mail**, nie die Person.

### Weitere Endpunkte

| Methode und Pfad | Zweck |
| --- | --- |
| `GET /api/health` | Erreichbarkeit |
| `GET /api/integrations/email/ping` | prüft das Import-Token von n8n |
| `GET/POST /api/landlord/listings` | Inserate (mit Kleinanzeigen-Anzeigen-ID) |
| `GET /api/landlord/applications`, `GET/DELETE …/applications/:id` | Vorgänge ansehen, löschen (inkl. Nachrichten, Rohdaten, Einladungen) |
| `GET /api/landlord/inbound-messages?status=assignment_required` | „Zuordnung erforderlich“ |
| `POST /api/landlord/inbound-messages/:id/assign` `{ "listingId": "…" }` | Zuordnung durch Vermieter |
| `DELETE /api/landlord/inbound-messages/:id` | unsichere Anfrage verwerfen |
| `POST /api/landlord/applications/:id/invitations` | „Zu MietSort einladen“ |
| `GET /api/invitations/:token` | Token prüfen (`valid`/`expired`/`invalid`) |
| `GET /api/landlord/email-connections`, `POST …/:id/disconnect` | Verbindung anzeigen/trennen |

Vermieter-Endpunkte nutzen im Prototyp einen **Vermieter-API-Schlüssel** statt einer
Anmeldung. Das ist ausschließlich für Tests gedacht.

### Datenmodell (neu, `server/src/db.js`)

`landlords` (Mandant) · `email_connections` (E-Mail-Verbindung, Import-Token nur als Hash,
Spalte für verschlüsselte Zugangsdaten) · `listings` (Inserat/Objekt mit externer Anzeigen-ID) ·
`applicants` (Interessent, je Vermieter) · `applications` (Vorgang, Phase) ·
`inbound_messages` (eingegangene Nachricht, eindeutig je Vermieter + Quelle + providerMessageId) ·
`application_messages` (Nachrichtenverlauf, Originaltext) · `invitations` (Token-Hash, Ablauf,
Status, Versandzeitpunkt). Alle Tabellen hängen am Vermieter; Löschen kaskadiert.

## 3. Setup-Anleitung (Testbetrieb)

Voraussetzungen: Node.js ≥ 22.13, eine n8n-Instanz (selbst gehostet, z. B. Docker), ein
**Testpostfach** mit IMAP-Zugang, das Kleinanzeigen-Benachrichtigungen erhält.

### 3.1 API starten

```sh
cp .env.example .env            # Werte lokal anpassen, .env nie committen
npm run admin -- create-landlord "Testvermieter"
#   → gibt Vermieter-ID und Vermieter-API-Schlüssel EINMAL aus
npm run admin -- create-connection <VermieterID> imap "Testpostfach"
#   → gibt das Import-Token für n8n EINMAL aus
npm run admin -- create-listing <VermieterID> "Titel der Anzeige" <Kleinanzeigen-Anzeigen-ID>
node --env-file=.env --disable-warning=ExperimentalWarning server/index.js
```

Die Anzeigen-ID steht in der Inserats-URL: `…/s-anzeige/<titel>/<ANZEIGEN-ID>-203-…`.
n8n muss die API erreichen. Läuft n8n in Docker und die API auf dem Rechner, ist das z. B.
`http://host.docker.internal:8787` und die API braucht `MIETSORT_API_HOST=0.0.0.0`.
Für einen öffentlich erreichbaren Server nur hinter HTTPS betreiben.

### 3.2 Testpostfach verbinden und n8n-Credentials anlegen

In n8n unter **Credentials → Add credential**:

1. **IMAP**: Name `MietSort Testpostfach (IMAP)`, Host/Port/SSL des Anbieters, Benutzer und
   **App-Passwort** des Testpostfachs (bei Gmail/Outlook/GMX/Web.de ist meist ein App-Passwort
   oder die IMAP-Freischaltung nötig).
2. **Header Auth**: Name `MietSort Import-Token`, Header-Name `Authorization`,
   Wert `Bearer <Import-Token aus 3.1>`.

Zugangsdaten stehen damit nur im verschlüsselten n8n-Credential-Store (`N8N_ENCRYPTION_KEY`),
nicht im Workflow und nicht im Repository.

### 3.3 Umgebungsvariablen der n8n-Instanz

```
MIETSORT_API_BASE_URL=http://host.docker.internal:8787
N8N_BLOCK_ENV_ACCESS_IN_NODE=false     # damit der Workflow $env lesen darf
EXECUTIONS_DATA_PRUNE=true
EXECUTIONS_DATA_MAX_AGE=168            # Fehl-Ausführungen nach 7 Tagen löschen
```

Wer `$env` nicht freigeben möchte, trägt die API-URL direkt im Node
„MietSort: Anfrage importieren“ ein. Die URL ist kein Geheimnis.

### 3.4 Workflow importieren und aktivieren

1. n8n → **Workflows → Import from File** → `n8n/workflows/kleinanzeigen-email-intake.json`.
2. Im Node „IMAP: Testpostfach“ das IMAP-Credential auswählen, im Node
   „MietSort: Anfrage importieren“ das Header-Auth-Credential.
3. Speichern, dann oben rechts **Active** einschalten. Der Workflow ist beim Import inaktiv.

Der IMAP-Trigger ruft nur **ungelesene Mails von `kleinanzeigen.de`** ab (Suche auf dem
Mailserver) und ändert nichts im Postfach (kein „gelesen“-Markieren, kein Löschen).

### 3.5 Testmail verarbeiten

- Einfachster Weg: im Testpostfach eine echte Kleinanzeigen-Benachrichtigung ungelesen lassen
  bzw. als ungelesen markieren, oder sich selbst über ein zweites Kleinanzeigen-Konto zur
  eigenen Testanzeige schreiben.
- Eine Mail von einem anderen Absender (z. B. eine synthetische Fixture) wird vom
  IMAP-Filter **absichtlich ignoriert**. Für einen Probelauf ohne Kleinanzeigen kann man im
  Trigger vorübergehend `customEmailConfig` auf die eigene Absenderadresse ändern; die
  Absenderprüfung im Vorfilter lässt solche Mails trotzdem nicht durch. Parser und API sind
  stattdessen über `npm test` mit den Fixtures geprüft.
- Ergebnis prüfen: `GET /api/landlord/applications` bzw.
  `GET /api/landlord/inbound-messages` mit dem Vermieter-API-Schlüssel.

### 3.6 API-Verbindung prüfen

```sh
curl -s http://localhost:8787/api/health
curl -s -H "Authorization: Bearer <Import-Token>" http://localhost:8787/api/integrations/email/ping
```

Aus n8n heraus: den HTTP-Node einmal manuell mit einem Testitem ausführen; `401` heißt
Credential falsch, `403` Verbindung getrennt, Verbindungsfehler heißt URL/Netzwerk prüfen.

### 3.7 Sicher deaktivieren / trennen

- Sofort: in n8n den Workflow auf **Inactive** stellen. Es werden keine Mails mehr abgerufen.
- Verbindung serverseitig sperren: `npm run admin -- disconnect <VerbindungsID>` oder
  `POST /api/landlord/email-connections/:id/disconnect`. Das Import-Token ist sofort ungültig.
- Postfach-Zugang entziehen: IMAP-Credential in n8n löschen und das App-Passwort beim
  Mailanbieter widerrufen.
- Importierte Daten löschen: `DELETE /api/landlord/applications/:id` bzw. `…/inbound-messages/:id`.

## 4. Fehlerbehandlung und Idempotenz

- **Idempotenz**: eindeutiger Schlüssel (Vermieter, Quelle, `providerMessageId`) in der
  Datenbank; doppelte Zustellung oder Wiederholung liefert `duplicate`, nie einen zweiten Vorgang.
- **Wiederholung**: HTTP-Node mit 3 Versuchen im Abstand von 5 s. Wiederholungen sind dank
  Idempotenz gefahrlos.
- **Fehlerstatus**: fehlende Pflichtfelder oder API-Fehler enden in „Fehlerstatus: manuelle
  Prüfung“ (Stop and Error). Die Ausführung erscheint in n8n als fehlgeschlagen und kann nach
  Behebung erneut ausgeführt werden. Der Fehlertext enthält nur Fehlercode, HTTP-Status und
  `providerMessageId`.
- **Kein Datenverlust**: die Mail bleibt unverändert im Postfach. Achtung: der IMAP-Trigger
  ruft dieselbe Mail nicht von selbst erneut ab. Fehlgeschlagene Ausführungen müssen deshalb
  in n8n erneut ausgeführt werden (siehe offene Punkte).
- **Logs**: API und Workflow protokollieren nur IDs, Status und Fehlercodes. Erfolgreiche
  n8n-Ausführungen werden nicht gespeichert (`saveDataSuccessExecution: none`).

## 5. Abgrenzung Prototyp ↔ produktive Architektur

| Thema | Prototyp (jetzt) | Produktion (später, im MietSort-Backend) |
| --- | --- | --- |
| Postfach-Zugang | ein Testpostfach, IMAP-Credential manuell in n8n | Vermieter verbindet Postfach selbst in MietSort per OAuth (Google/Microsoft) bzw. IMAP; Tokens verschlüsselt in `email_connections.encrypted_credentials` (AES-256-GCM, `server/src/security.js`) |
| Zuordnung Verbindung → Vermieter | ein Import-Token je Verbindung, per CLI angelegt | Verbindung entsteht beim OAuth-Flow; n8n bzw. ein Worker erhält pro Lauf nur die Verbindungs-ID |
| Vermieter-Zugriff | API-Schlüssel per CLI | reguläre Anmeldung mit Sitzungen, Rollen Vermieter/Mieter |
| Mail-Abruf | n8n IMAP-Trigger | Gmail Push (Pub/Sub, `users.watch`) bzw. Microsoft Graph Change Notifications mit Abruf nur der gemeldeten Nachricht; alternativ Backend-Worker. n8n bleibt optional Verarbeitungsschicht |
| Datenhaltung | SQLite-Datei | verwaltete Datenbank (z. B. PostgreSQL) im EU/EWR-Hosting, Backups, Löschfristen |
| Einladungsversand | aus bzw. Webhook an Testadresse | Maildienst mit AV-Vertrag, Versand nur an echte Empfänger nach Freigabe |
| Frontend | unverändert (localStorage-Demo) | Ansichten „Zuordnung erforderlich“ und „Zu MietSort einladen“ an die API anbinden |

### OAuth später benutzerbezogen

- **Google**: OAuth-Client im Google-Cloud-Projekt von MietSort, Scope möglichst eng
  (`gmail.readonly`; `gmail.metadata` reicht nicht für den Text). Gmail-Scopes sind
  „restricted“: Verifizierung durch Google und ggf. Sicherheitsprüfung (CASA) einplanen.
  Ablauf: Vermieter klickt „Postfach verbinden“ → Google-Consent → Backend speichert
  Refresh-Token verschlüsselt → `users.watch` mit Label-/Absenderfilter → Abruf nur der
  gemeldeten Mails von Kleinanzeigen.
- **Microsoft**: App-Registrierung in Entra ID (Multi-Tenant + private Konten), delegierte
  Berechtigung `Mail.Read` und `offline_access`; Graph-Subscription auf den Posteingang,
  Filter auf Absender.
- In beiden Fällen: Token-Widerruf beim Trennen, Speichern nur verschlüsselt, Schlüssel im
  Secret-Store (nicht in der Datenbank), Abruf nur passender Absender.

## 6. Datenschutz und Sicherheit

Umgesetzt: serverseitiger IMAP-Filter (unbeteiligte Mails werden nicht abgerufen) ·
Vorfilter nur auf Metadaten · keine Anhänge · keine Speicherung des Postfachs · Import-Token
und Einladungs-Token nur als Hash · Mandantentrennung in allen Abfragen (getestet) ·
Import-API mit Token-Schutz · strikte Payload-Validierung · keine Personendaten in Logs
(getestet) · Löschen von Vorgängen und Rohdaten · Verbindung trennbar · Einladungen nur auf
aktive Vermieter-Aktion, Versand standardmäßig aus · keine automatische Annahme, Ablehnung
oder Bewertung von Personen; die Konfidenz betrifft nur die Mail-Erkennung.

**Vor Produktivbetrieb juristisch zu prüfen** (keine Rechtsberatung, nur Hinweise):
Datenschutzerklärung · Auftragsverarbeitungsverträge (Hosting, n8n, Maildienst,
ggf. Google/Microsoft) · Löschkonzept und Fristen · Anbieterprüfung inkl. EU/EWR-Hosting ·
Rechtsgrundlage für die Verarbeitung von Interessentendaten · Zulässigkeit der
automatisierten Auswertung von Kleinanzeigen-Benachrichtigungen (Nutzungsbedingungen).

## 7. Zu prüfende Annahmen (mit einer echten, anonymisierten Mail)

Alle Muster stehen oben in `n8n/parser/kleinanzeigen-parser.js`:

1. Absender-Domain(s) der Benachrichtigungen (`kleinanzeigen.de`, Subdomains wie `mail.`).
2. Betreffzeilen von Anfragen und von Antworten im Verlauf; Betreff der Systemmails.
3. Ob die Mail eine Weiterleitungsadresse (Antworten per Mail möglich) oder nur
   `noreply` enthält, und in welchem Header (From, Reply-To).
4. Format der Inserats-URL und Position der Anzeigen-ID; Text „Anzeigennummer“.
5. Marker vor der Nachricht („Nachricht von …:“) und Beginn des Fußbereichs.
6. Ob ein Link zur Unterhaltung mit stabiler ID enthalten ist (für `threadId`).
7. Ob Text- und HTML-Teil vorhanden sind und welche Kodierung genutzt wird.
8. Ob Kleinanzeigen bei mehreren Anfragen derselben Person dieselbe Weiterleitungsadresse nutzt
   (davon hängt „zweite Anfrage derselben Person“ ab).

## 8. Benötigte Zugangsdaten und Entscheidungen

- [ ] Anonymisierte Kleinanzeigen-Originalmail(s) als `.eml` (mindestens: neue Anfrage,
      Antwort im Verlauf, Systemmail)
- [ ] Postfach-Anbieter für den Test (IMAP-Host, Port, App-Passwort) – Standard im Workflow: IMAP
- [ ] n8n-Instanz (wo betrieben? selbst gehostet / n8n Cloud, Region)
- [ ] Hosting der MietSort-API für den Test (Erreichbarkeit aus n8n)
- [ ] Entscheidung: Einladung an Kleinanzeigen-Weiterleitungsadresse zulässig/erwünscht?
- [ ] Maildienst bzw. n8n-Workflow für den Einladungsversand (Webhook) und Testadresse
- [ ] Ziel-Architektur Postfach: OAuth im Backend (Google/Microsoft) vs. n8n
- [ ] Frontend-Anbindung der neuen API (Login, Ansicht „Zuordnung erforderlich“, Button „Zu MietSort einladen“)

## 9. Bekannte Risiken und offene Punkte

- **Parser ungeprüft gegen echte Mails**; Kleinanzeigen kann Format jederzeit ändern →
  `parserVersion` erhöhen, Fixtures ergänzen.
- Mails, die beim Abruf fehlschlagen, werden nicht automatisch erneut abgerufen (IMAP-Trigger
  merkt sich die letzte UID). Erneute Ausführung über n8n; später Backend-Abruf mit
  eigenem Wiederholungsmechanismus.
- Liest der Vermieter eine Mail im Mailprogramm, bevor n8n sie abruft, fällt sie aus dem
  `UNSEEN`-Filter (bei aktivem Trigger in der Regel unkritisch, da IMAP IDLE sofort reagiert).
- Fehlgeschlagene n8n-Ausführungen enthalten Mail-Inhalte, bis sie gelöscht werden
  (`EXECUTIONS_DATA_MAX_AGE`).
- „Gleiche Person“ wird über die E-Mail-Adresse erkannt; bei wechselnden Weiterleitungsadressen
  entsteht ggf. ein zweiter Vorgang.
- Vermieter-API-Schlüssel und SQLite sind nur für Tests geeignet.
- `node:sqlite` ist in Node 22 als experimentell markiert (stabil genug für den Prototyp).
- Die optionale KI-Extraktion als zweite Stufe ist **nicht** umgesetzt. Falls später nötig:
  nur bei `confidence` unter dem Schwellwert, nur Nachrichtenausschnitt, striktes JSON-Schema,
  Ergebnis wie jeder andere Payload durch die API validieren, eigene `parserVersion`
  (z. B. `v1+llm`), keine Bewertung von Personen.

## 10. Tests

```sh
npm test            # Parser, Workflow, API (Node ≥ 22.13, keine Abhängigkeiten)
npm run build:n8n   # nach Änderungen am Parser: Workflow neu erzeugen
```

Abgedeckt (mit synthetischen Fixtures): neue Anfrage zu bekanntem Inserat · zweite Anfrage
derselben Person · Antwort im bestehenden Verlauf · unbekanntes Inserat · doppelt empfangene
Nachricht (auch parallel) · Systemmail und private Mail · fehlender Name · fehlende/verdeckte
E-Mail-Adresse · mehrdeutige Inseratszuordnung · fehlerhafte API-Antworten (401/403/400/415,
Fehlerausgang im Workflow) · Mandantentrennung · Einladung nur auf Aktion, Testmodus,
Ablauf · Löschen · keine Personendaten in Logs.
