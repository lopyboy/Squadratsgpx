// Sérialisation GPX minimale (1 <trk>/<trkseg>) à partir d'une liste de points [lon, lat].
// Format standard, consommable par gpx.studio / Garmin, cohérent avec l'écosystème existant.

function escapeXml(str) {
  return String(str).replace(/[<>&'"]/g, (c) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;"
  }[c]));
}

export function buildGpx(coordinates, { name = "Boucle SquadGPX" } = {}) {
  const points = coordinates
    .map(([lon, lat]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="squadgpx" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${escapeXml(name)}</name>
    <trkseg>
${points}
    </trkseg>
  </trk>
</gpx>
`;
}
