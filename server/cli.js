// Verwaltungswerkzeug für den Prototyp. Geheimnisse werden nur einmal ausgegeben
// und ausschließlich als Hash gespeichert.
//
//   npm run admin -- create-landlord "Testvermieter"
//   npm run admin -- create-connection <landlordId> imap "Testpostfach"
//   npm run admin -- create-listing <landlordId> "Titel" <kleinanzeigenAnzeigenId>
//   npm run admin -- disconnect <connectionId>
//   npm run admin -- list

import { loadConfig } from "./src/config.js";
import { openDatabase } from "./src/db.js";
import { hashSecret, newId, newSecret } from "./src/security.js";

const [command, ...args] = process.argv.slice(2);
const db = openDatabase(loadConfig().databasePath);
const now = () => new Date().toISOString();

function usage() {
  console.log("Befehle: create-landlord <name> | create-connection <landlordId> <imap|gmail|microsoft> <label> | create-listing <landlordId> <titel> [anzeigenId] [url] | disconnect <connectionId> | list");
  process.exit(1);
}

switch (command) {
  case "create-landlord": {
    if (!args[0]) usage();
    const id = newId();
    const apiKey = newSecret();
    db.prepare("INSERT INTO landlords (id, display_name, api_key_hash, created_at) VALUES (?, ?, ?, ?)").run(id, args[0], hashSecret(apiKey), now());
    console.log(`Vermieter angelegt: ${id}`);
    console.log(`Vermieter-API-Schlüssel (nur jetzt sichtbar, nicht committen): ${apiKey}`);
    break;
  }
  case "create-connection": {
    const [landlordId, provider, label] = args;
    if (!landlordId || !provider || !label) usage();
    const id = newId();
    const token = newSecret();
    db.prepare("INSERT INTO email_connections (id, landlord_id, provider, label, import_token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, landlordId, provider, label, hashSecret(token), now());
    console.log(`E-Mail-Verbindung angelegt: ${id}`);
    console.log(`Import-Token für n8n (nur jetzt sichtbar, in n8n als Credential hinterlegen): ${token}`);
    break;
  }
  case "create-listing": {
    const [landlordId, title, externalId, url] = args;
    if (!landlordId || !title) usage();
    const id = newId();
    db.prepare("INSERT INTO listings (id, landlord_id, title, external_source, external_listing_id, external_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, landlordId, title, externalId ? "kleinanzeigen" : null, externalId || null, url || null, now());
    console.log(`Inserat angelegt: ${id}`);
    break;
  }
  case "disconnect": {
    if (!args[0]) usage();
    const info = db.prepare("UPDATE email_connections SET status = 'disconnected', disconnected_at = ?, encrypted_credentials = NULL WHERE id = ?").run(now(), args[0]);
    console.log(info.changes ? "Verbindung getrennt. Das Import-Token ist ab sofort ungültig." : "Verbindung nicht gefunden.");
    break;
  }
  case "list": {
    console.table(db.prepare("SELECT id, display_name FROM landlords").all());
    console.table(db.prepare("SELECT id, landlord_id, provider, label, status FROM email_connections").all());
    console.table(db.prepare("SELECT id, landlord_id, title, external_listing_id FROM listings").all());
    break;
  }
  default:
    usage();
}
db.close();
