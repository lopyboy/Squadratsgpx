import "dotenv/config";

export const config = {
  port: Number(process.env.PORT || 3001),
  valhallaUrl: process.env.VALHALLA_URL || "https://valhalla1.openstreetmap.de",
  nominatimUrl: process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org",
  nominatimUserAgent:
    process.env.NOMINATIM_USER_AGENT || "squadgpx/1.0 (contact: unset@example.com)",
  squadratsTileHosts: (
    process.env.SQUADRATS_TILE_HOSTS || "https://tiles2.squadrats.com,https://tiles1.squadrats.com"
  )
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean),
  defaultMarginMinutes: Number(process.env.DEFAULT_MARGIN_MINUTES || 5),
  // Plafond par défaut du trajet voiture ALLER si le client ne l'envoie pas. Volontairement
  // bas : la valeur par défaut doit privilégier une course qui part d'ici.
  defaultMaxDriveMinutes: Number(process.env.DEFAULT_MAX_DRIVE_MINUTES || 10)
};
