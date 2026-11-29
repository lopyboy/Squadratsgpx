// File d'attente simple pour espacer les appels vers un service externe partagé
// (Nominatim: 1 req/s max: Valhalla démo publique: pas de rafale). Une instance par service.

export function createQueue({ minIntervalMs }) {
  let lastRunAt = 0;
  let tail = Promise.resolve();

  return function enqueue(task) {
    const runAfter = tail;
    const result = runAfter.then(async () => {
      const wait = Math.max(0, lastRunAt + minIntervalMs - Date.now());
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastRunAt = Date.now();
      return task();
    });
    // La chaîne continue même si une tâche échoue (sinon toute requête suivante resterait bloquée).
    tail = result.catch(() => {});
    return result;
  };
}
