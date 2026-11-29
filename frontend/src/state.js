// Réglages mémorisés dans le navigateur (le serveur ne garde rien).
const PREFIX = "squadgpx.";

function read(key, fallback) {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // stockage indisponible (navigation privée...) : l'appli marche quand même
  }
}

export const getUid = () => {
  // compatibilité avec l'ancienne version, qui stockait l'uid sans JSON
  try {
    const legacy = localStorage.getItem(PREFIX + "uid");
    if (legacy && !legacy.startsWith('"')) return legacy;
  } catch {}
  return read("uid", "");
};
export const setUid = (v) => write("uid", v);

export const getPrefs = () => ({
  mode: read("mode", "yardinho"),
  km: read("km", 10),
  exact: read("exact", false),
  noBack: read("noBack", false),
  pace: read("pace", "5:30"),
  drive: read("drive", 0),
  uber: read("uber", ""),
  address: read("address", ""),
  start: read("start", null) // { lat, lon }
});
export const setPref = (key, value) => write(key, value);
