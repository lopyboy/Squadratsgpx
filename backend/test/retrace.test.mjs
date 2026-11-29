import test from "node:test";
import assert from "node:assert/strict";
import { analyzeRetrace, isClean } from "../src/lib/retrace.js";

const KM = 1 / 111.32; // degrés de latitude par km
const line = (pts) => pts.map(([e, n]) => [1 + e * KM * 1.5, 49 + n * KM]);

test("un aller-retour pur est détecté comme non propre", () => {
  const out = [[0, 0], [1, 0], [2, 0], [3, 0]];
  const a = analyzeRetrace(line([...out, ...out.slice(0, -1).reverse()]));
  assert.ok(a.retracedMeters > 2000, `${a.retracedMeters}`);
  assert.equal(isClean(a), false);
});

test("une vraie boucle est propre", () => {
  const a = analyzeRetrace(line([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]));
  assert.equal(isClean(a), true);
});

test("une longue antenne dans une boucle est détectée", () => {
  const a = analyzeRetrace(line([[0, 0], [1, 0], [1, 1], [2, 1], [1, 1], [0, 1], [0, 0]]));
  assert.ok(a.retracedMeters > 500);
  assert.equal(isClean(a), false);
});
