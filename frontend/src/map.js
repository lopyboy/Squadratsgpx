import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

const OSM_STYLE = {
  version: 8,
  sources: {
    osm: {
      type: "raster",
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      attribution: "© OpenStreetMap contributors"
    }
  },
  layers: [{ id: "osm", type: "raster", source: "osm" }]
};

const EMPTY = { type: "FeatureCollection", features: [] };
let map = null;
let ready = false;
let pending = null;

export function initMap(containerId) {
  map = new maplibregl.Map({ container: containerId, style: OSM_STYLE, center: [2.35, 48.85], zoom: 11 });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.on("load", () => {
    const src = (id) => map.addSource(id, { type: "geojson", data: EMPTY });
    src("owned"); src("new"); src("window"); src("drive"); src("route"); src("start");

    map.addLayer({ id: "owned-fill", type: "fill", source: "owned", paint: { "fill-color": "#64748b", "fill-opacity": 0.32 } });
    map.addLayer({
      id: "new-fill", type: "fill", source: "new",
      paint: {
        "fill-opacity": 0.7,
        "fill-color": ["match", ["get", "category"],
          "new-isolated", "#a855f7",
          "uber-missing", "#0ea5e9",
          "uber-uncovered", "#dc2626",
          "#f59e0b"]
      }
    });
    map.addLayer({ id: "window-line", type: "line", source: "window", paint: { "line-color": "#0369a1", "line-width": 3, "line-dasharray": [2, 1] } });
    map.addLayer({ id: "drive-line", type: "line", source: "drive", paint: { "line-color": "#2563eb", "line-width": 4, "line-dasharray": [2, 2] } });
    map.addLayer({ id: "route-casing", type: "line", source: "route", paint: { "line-color": "#ffffff", "line-width": 8, "line-opacity": 0.8 } });
    map.addLayer({ id: "route-line", type: "line", source: "route", paint: { "line-color": "#16a34a", "line-width": 5 } });
    map.addLayer({
      id: "start-dot", type: "circle", source: "start",
      paint: { "circle-radius": 8, "circle-color": "#facc15", "circle-stroke-width": 3, "circle-stroke-color": "#1f2937" }
    });
    ready = true;
    if (pending) { draw(pending); pending = null; }
  });
}

function draw(opt) {
  const set = (id, data) => map.getSource(id).setData(data || EMPTY);
  set("owned", opt.squaresPreview?.owned);
  set("new", opt.squaresPreview?.new);
  set("window", opt.windowRing
    ? { type: "Feature", geometry: { type: "LineString", coordinates: opt.windowRing } }
    : null);
  set("drive", opt.driveRoute ? { type: "Feature", geometry: opt.driveRoute.geometry } : null);
  set("route", { type: "Feature", geometry: opt.runRoute.geometry });
  set("start", { type: "Feature", geometry: { type: "Point", coordinates: [opt.runStart.lon, opt.runStart.lat] } });

  const bounds = new maplibregl.LngLatBounds();
  for (const c of opt.runRoute.geometry.coordinates) bounds.extend(c);
  if (opt.driveRoute) for (const c of opt.driveRoute.geometry.coordinates) bounds.extend(c);
  map.fitBounds(bounds, { padding: 36, maxZoom: 16, duration: 400 });
}

export function showOption(opt) {
  if (!map) return;
  map.resize();
  if (ready) draw(opt);
  else pending = opt;
}
