// Technische Protokollierung: nur IDs, Status und Fehlercodes.
// Keine Namen, E-Mail-Adressen, Nachrichtentexte oder Betreffzeilen.

export function createLogger({ silent = false, sink = console } = {}) {
  const write = (level, event, fields = {}) => {
    if (silent) return;
    sink[level === "error" ? "error" : "log"](JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields)
  };
}
