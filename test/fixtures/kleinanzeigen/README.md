# Synthetische Test-Fixtures (KEINE Originalmails)

Alle Dateien mit dem Präfix `SYNTHETIC-` sind **frei erfunden**. Sie bilden das
*angenommene* Format von Kleinanzeigen-Benachrichtigungen nach und enthalten keine
echten Personen, Adressen oder Anzeigen. Namen sind Platzhalter („Testperson …“),
Adressen liegen auf erfundenen Weiterleitungs-IDs oder `example.org`.

Diese Fixtures belegen nur, dass Parser, API und Workflow mit dem angenommenen Format
zusammenspielen. Sie belegen **nicht**, dass echte Kleinanzeigen-Mails erkannt werden.

Sobald eine anonymisierte Originalmail vorliegt:

1. Als `REAL-ANON-<fall>.eml` hier ablegen (vorher Namen, Adressen, Telefonnummern,
   Anzeigentexte und IDs ersetzen; Struktur, Header-Namen und Textmarker unverändert lassen).
2. Die Annahmen in `docs/n8n-email-intake.md` („Zu prüfende Annahmen“) abgleichen.
3. Muster in `n8n/parser/kleinanzeigen-parser.js` anpassen, `PARSER_VERSION` erhöhen,
   `npm run build:n8n` und `npm test` ausführen.

| Datei | Testfall |
| --- | --- |
| SYNTHETIC-01-new-inquiry.eml | neue Anfrage zu bekanntem Inserat (multipart, HTML mit Tracking) |
| SYNTHETIC-02-second-inquiry-same-person.eml | zweite Anfrage derselben Person |
| SYNTHETIC-03-reply-in-thread.eml | Antwort im bestehenden Verlauf, mit Zitat |
| SYNTHETIC-04-unknown-listing.eml | Anfrage zu unbekanntem Inserat (nur HTML) |
| SYNTHETIC-05-system-notification.eml | Kleinanzeigen-Systemmail, keine Anfrage |
| SYNTHETIC-06-private-mail.eml | private Mail eines fremden Absenders |
| SYNTHETIC-07-missing-name.eml | fehlender Name |
| SYNTHETIC-08-hidden-email.eml | fehlende/verdeckte E-Mail-Adresse |
| SYNTHETIC-09-ambiguous-listing.eml | mehrdeutige Inseratszuordnung |
| (01 doppelt gesendet) | doppelt empfangene Nachricht |
