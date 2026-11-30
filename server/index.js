import { createHttpServer } from "./src/app.js";
import { loadConfig } from "./src/config.js";
import { openDatabase } from "./src/db.js";
import { createLogger } from "./src/log.js";

const config = loadConfig();
const logger = createLogger();
const db = openDatabase(config.databasePath);
const server = createHttpServer({ db, config, logger });

server.listen(config.port, config.host, () => {
  logger.info("api.started", { host: config.host, port: config.port, invitationDeliveryMode: config.invitationDeliveryMode });
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
}
