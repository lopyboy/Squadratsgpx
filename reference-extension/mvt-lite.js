// =====================================================================================
// mvt-lite.js — Décodeur MVT (Mapbox/MapLibre Vector Tile) minimal, sans dépendance.
//
// Vérifié manuellement sur un échantillon réel de tuile Squadrats (tiles2.squadrats.com) :
// décode correctement les 9 couches (squadrats, squadratinhos, yard, yardinho,
// ubersquadrat, ubersquadratinho, backyards, backyardinhos, squadratsoutline) avec
// leurs géométries et propriétés (name, size).
//
// Ne gère pas 100% de la spec protobuf/MVT (pas besoin ici : les tuiles Squadrats
// n'utilisent qu'un sous-ensemble simple du format).
// =====================================================================================

const textDecoder = new TextDecoder("utf-8");

function readVarint(buf, pos) {
  let result = 0, shift = 0, b;
  do {
    b = buf[pos.i++];
    result |= (b & 0x7f) << shift;
    shift += 7;
  } while (b & 0x80);
  return result >>> 0;
}

function zigzag(n) {
  return (n >> 1) ^ (-(n & 1));
}

function readString(buf, pos, len) {
  const bytes = buf.subarray(pos.i, pos.i + len);
  pos.i += len;
  return textDecoder.decode(bytes);
}

function skipField(buf, pos, wireType) {
  if (wireType === 0) readVarint(buf, pos);
  else if (wireType === 2) { const len = readVarint(buf, pos); pos.i += len; }
  else if (wireType === 5) pos.i += 4;
  else if (wireType === 1) pos.i += 8;
  else throw new Error("Type de champ protobuf inconnu : " + wireType);
}

function readValue(buf, pos, len) {
  const end = pos.i + len;
  let value = null;
  while (pos.i < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wireType = tag & 0x7;
    if (field === 1 && wireType === 2) {
      const strLen = readVarint(buf, pos);
      value = readString(buf, pos, strLen);
    } else if ((field === 4 || field === 5 || field === 6) && wireType === 0) {
      value = readVarint(buf, pos);
    } else if (field === 7 && wireType === 0) {
      value = !!readVarint(buf, pos);
    } else {
      skipField(buf, pos, wireType);
    }
  }
  return value;
}

function readFeature(buf, pos, len, keys, values) {
  const end = pos.i + len;
  const feature = { properties: {}, geometry: [], type: 0 };

  while (pos.i < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wireType = tag & 0x7;

    if (field === 2 && wireType === 2) {
      const tagsLen = readVarint(buf, pos);
      const tagsEnd = pos.i + tagsLen;
      const tagIds = [];
      while (pos.i < tagsEnd) tagIds.push(readVarint(buf, pos));
      for (let i = 0; i < tagIds.length; i += 2) {
        const k = keys[tagIds[i]];
        const v = values[tagIds[i + 1]];
        if (k !== undefined) feature.properties[k] = v;
      }
    } else if (field === 3 && wireType === 0) {
      feature.type = readVarint(buf, pos);
    } else if (field === 4 && wireType === 2) {
      const geomLen = readVarint(buf, pos);
      const geomEnd = pos.i + geomLen;
      while (pos.i < geomEnd) feature.geometry.push(readVarint(buf, pos));
    } else {
      skipField(buf, pos, wireType);
    }
  }
  return feature;
}

function readLayer(buf, pos, len) {
  const end = pos.i + len;
  const layer = { name: "", extent: 4096, features: [], keys: [], values: [] };
  const rawFeatures = [];

  while (pos.i < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wireType = tag & 0x7;

    if (field === 1 && wireType === 2) {
      const l = readVarint(buf, pos);
      layer.name = readString(buf, pos, l);
    } else if (field === 2 && wireType === 2) {
      const l = readVarint(buf, pos);
      rawFeatures.push({ start: pos.i, len: l });
      pos.i += l;
    } else if (field === 3 && wireType === 2) {
      const l = readVarint(buf, pos);
      layer.keys.push(readString(buf, pos, l));
    } else if (field === 4 && wireType === 2) {
      const l = readVarint(buf, pos);
      const valPos = { i: pos.i };
      layer.values.push(readValue(buf, valPos, l));
      pos.i += l;
    } else if (field === 5 && wireType === 0) {
      layer.extent = readVarint(buf, pos);
    } else if (field === 15 && wireType === 0) {
      readVarint(buf, pos); // version, ignorée
    } else {
      skipField(buf, pos, wireType);
    }
  }

  layer.features = rawFeatures.map(({ start, len: flen }) => {
    const fpos = { i: start };
    return readFeature(buf, fpos, flen, layer.keys, layer.values);
  });

  return layer;
}

export function decodeMvt(arrayBuffer) {
  const buf = new Uint8Array(arrayBuffer);
  const pos = { i: 0 };
  const layers = [];

  while (pos.i < buf.length) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wireType = tag & 0x7;

    if (field === 3 && wireType === 2) {
      const len = readVarint(buf, pos);
      const layerEnd = pos.i + len;
      layers.push(readLayer(buf, pos, len));
      pos.i = layerEnd;
    } else {
      skipField(buf, pos, wireType);
    }
  }
  return layers;
}

// Convertit la géométrie brute (commandes MVT) en anneaux [[x,y], ...] en unités locales (0..extent)
export function decodeGeometry(commands) {
  const rings = [];
  let ring = null;
  let x = 0, y = 0;
  let i = 0;

  while (i < commands.length) {
    const cmdInt = commands[i++];
    const cmd = cmdInt & 0x7;
    const count = cmdInt >> 3;

    if (cmd === 1 || cmd === 2) { // MoveTo / LineTo
      for (let c = 0; c < count; c++) {
        const dx = zigzag(commands[i++]);
        const dy = zigzag(commands[i++]);
        x += dx;
        y += dy;
        if (cmd === 1) {
          if (ring) rings.push(ring);
          ring = [[x, y]];
        } else {
          ring.push([x, y]);
        }
      }
    } else if (cmd === 7) { // ClosePath
      if (ring && ring.length) ring.push(ring[0]);
    }
  }
  if (ring) rings.push(ring);
  return rings;
}

// Test point-dans-polygone (règle pair/impair), cumulé sur TOUS les anneaux d'une feature :
// gère correctement les éventuels trous sans avoir à distinguer extérieur/intérieur.
export function pointInRings(px, py, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const intersect = (yi > py) !== (yj > py) &&
        px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
  }
  return inside;
}
