# SquadGPX

Planificateur de boucle de course pour **agrandir son yardinho** ([Squadrats](https://squadrats.com))
dans un temps disponible donné (trajet voiture aller-retour inclus). Réutilise la logique de
décodage/rastérisation de l'extension Chrome de référence (`reference-extension/`) côté backend.

L'objectif optimisé n'est pas le nombre brut de nouvelles cases mais la **croissance de la zone
connexe de squadratinhos possédés** : gagner des cases isolées loin de chez soi ne fait pas
grandir le yardinho, et ne doit donc pas justifier un long trajet.

## Architecture

- `backend/` — API Node/Express : géocodage (proxy Nominatim), grille Squadrats (décodage MVT
  porté de `reference-extension/`), routage (proxy Valhalla), algorithme de planification
  (`backend/src/services/planner.js`).
- `frontend/` — SPA Vite + JS vanilla, carte MapLibre GL (tuiles OSM raster), formulaire, export GPX.

## Lancer (le plus simple)

- **Windows** : double-clic sur `Lancer SquadGPX.bat` (Node.js LTS doit être installé). La première
  fois, il installe ce qu'il faut tout seul. Garde la fenêtre ouverte, puis va sur http://localhost:3001.
- **Mac / Linux** : `./lancer.sh`.
- Depuis un téléphone sur le même Wi-Fi : l'adresse `http://192.168.x.x:3001` s'affiche dans la fenêtre.
  (Le bouton « Ma position » ne marche pas en http hors de l'ordinateur : taper une adresse.)

Le frontend est déjà construit dans `frontend/dist` et servi par le backend : un seul programme.

### Développement (facultatif)

```bash
cd backend && npm install && npm run dev      # API sur :3001
cd frontend && npm install && npm run dev     # http://localhost:5173, proxy /api -> :3001
cd frontend && npm run build                   # régénère frontend/dist
```

## Renseigner son uid Squadrats

Au premier lancement (ou via l'icône ⚙ en haut à droite), il faut renseigner l'`uid` Squadrats :

1. Se connecter sur [squadrats.com](https://squadrats.com).
2. Ouvrir les DevTools du navigateur (F12) → onglet **Application** (Chrome) / **Stockage**
   (Firefox) → **Cookies** → `squadrats.com`.
3. Copier la valeur du cookie `uid` et la coller dans le champ de réglages, puis cliquer sur
   **Vérifier**.

L'uid est stocké uniquement en `localStorage` du navigateur (le backend est stateless et ne
persiste rien) et envoyé au backend à chaque requête.

## Utilisation

Deux onglets :

**🟧 Yardinho** — tu donnes une distance max (ex. 10 km). L'appli calcule plusieurs trajets
(≈ 40 %, 70 % et 100 % de cette distance) et indique **le plus rentable par km** (⭐) et **le plus
gros gain** (🏆). Case à cocher « distance exacte » pour un seul trajet à la distance voulue.

**🟦 Ubersquadratinho** — tu donnes une distance max. L'appli cherche le plus grand carré N×N déjà à
toi autour du départ, puis les carrés (N+1)×(N+1) auxquels il manque le moins de cases, et propose
**les trajets les plus courts** qui les complètent. Si ton vrai uber est ailleurs, saisis sa taille
(facultatif). Après routage, chaque case visée est vérifiée sur le tracé : un trajet qui laisse une case
non couverte est quand même proposé, mais marqué ⚠ incomplet (cases en rouge) et placé après les
trajets complets.

**Cases à toi hors yardinho (orange clair)** — elles sont prises en compte : pour chaque case vierge
collée à une case à toi, l'appli calcule exactement de combien le yardinho grandirait si on la
prenait seule, avec une voisine, ou avec deux (`computeBridgePotential`). Combler un trou qui
sépare le yardinho d'une « poche » de cases intérieures les lui raccroche d'un coup, et ce
gain (la taille de la poche) devient le poids des cases du trou.

**⚡ Meilleur rendement (yardinho gagné par km)** — en mode yardinho, le premier trajet est calculé
par une recherche dédiée (`bestRatio` dans `/api/plan`, avec `targetKm` = distance max) :
1. pour chaque départ, on construit hors réseau des boucles à plusieurs budgets (25 % → 100 % du max,
   2 km minimum) et on note chacune par `score / km` ;
2. on route réellement les meilleures variantes (meilleur ratio estimé, 2e, et la distance max) ;
3. on retire les maillons faibles : un point de passage dont le score apporté par km économisé est
   inférieur au rendement moyen de la boucle (`trimForRatio`) ;
4. on ajoute les cases quasi gratuites près du tracé, seulement si le ratio ne baisse pas ;
5. on garde la variante dont le vrai tracé rapporte le plus par km.
Les trajets à distances fixes sont gardés à côté, pour comparer.

**Case « Aucun aller-retour »** — les deux modes évitent alors de repasser par les mêmes rues : les
tracés qui en contiennent (au-delà d'une tolérance de ~4 %) sont réparés ou écartés. Si le réseau de
rues ne permet pas de boucle propre (impasses, pont unique…), l'appli le dit plutôt que de mentir.

**Trajets optimisés** — un point de passage qui ne rapporte aucune case unique (déjà couverte par
le reste du parcours) est retiré s'il économise ≥ 60 m. Une case visée mais jamais traversée (lac,
propriété privée, pas de route) est abandonnée : l'appli reconstruit alors un autre trajet.

À l'inverse, les cases neuves (seules ou par paquets de 2-3 voisines) à moins de ~120 m du tracé sont évaluées et ajoutées
(point de passage) si le détour reste sous ~150 m et que la distance max est respectée.

Sur la carte : gris = déjà possédé, ambre = nouvelle case qui agrandit le yardinho, violet = nouvelle
case isolée, bleu ciel = case à gagner pour l'uber. Export GPX (et
partage sur mobile).

L'API : `POST /api/plan` (`targetKm` ou `totalMinutes`) et `POST /api/uber`
(`uid, start, maxKm, currentUber?, paceMinPerKm?`).

## Variables d'environnement (`backend/.env`)

| Variable | Rôle |
|---|---|
| `PORT` | Port HTTP du backend |
| `VALHALLA_URL` | Instance Valhalla utilisée pour le routage voiture/piéton. Par défaut le serveur de démo public `valhalla1.openstreetmap.de` (pas de SLA, rate-limited) — isolé dans `backend/src/services/routingClient.js` pour pouvoir basculer facilement vers une instance auto-hébergée. |
| `NOMINATIM_URL` / `NOMINATIM_USER_AGENT` | Géocodage d'adresse. Respecter la politique d'usage Nominatim (1 req/s max, `User-Agent` identifiant l'appli — mettre un contact valide). |
| `SQUADRATS_TILE_HOSTS` | Hôtes des tuiles vectorielles Squadrats (par défaut identiques à l'extension de référence). |
| `DEFAULT_MARGIN_MINUTES` | Marge de sécurité par défaut (minutes) si non précisée par le frontend. |
| `DEFAULT_MAX_DRIVE_MINUTES` | Plafond par défaut du trajet voiture **aller** si le frontend ne l'envoie pas (défaut 10). |

## Tests

```bash
cd backend && npm test
```

Tests du cœur algorithmique (`backend/test/`) : connexité du yardinho et pondération de frontière
en unitaire, plus un test end-to-end de `planTrip` avec les accès réseau simulés (Squadrats +
Valhalla). Les assertions encodent les régressions à éviter : départ candidat parti sur une zone
vierge lointaine, boucle qui n'utilise qu'une fraction du budget, trajet voiture disproportionné.

## Algorithme de planification

Détail commenté dans `backend/src/services/planner.js`, `loopBuilder.js` et `lib/yardinho.js`.
Le problème est une variante NP-difficile du *orienteering problem* : heuristique, pas de solveur
exact.

### Fonction objectif

```
score = croissance_yardinho + 0,25 x (cases neuves non rattachées)
```

**Définition du yardinho utilisée** (`lib/yardinho.js`, une seule fonction, facile à changer) : une
case compte si elle est à toi **et** que ses 4 voisines (nord, est, sud, ouest) sont à toi aussi ;
le yardinho est la plus grande zone connexe de ces cases « intérieures » (celle la plus proche du
départ). Un couloir d'une case de large ne vaut donc presque rien, et combler un trou rapporte
la case manquante et ses voisines.

`croissance_yardinho` est calculée exactement : on ajoute les cases que la boucle traverse et on
mesure de combien cette zone grandit. Cela compte aussi les **îlots déjà
possédés mais orphelins que la boucle vient raccrocher** — souvent le meilleur coup jouable.

Le départage final entre candidats se fait à l'efficacité `score / minutes totales`, ce qui
re-pénalise le temps de voiture.

### Pipeline

1. **Budget temps.** `course = total − 2 × voiture − marge`. Le plafond voiture est le minimum
   entre le réglage utilisateur et ce que le budget permet en gardant ≥ 12 min de course.
2. **Rayon de recherche** = portée voiture + portée course (et non plus une constante), ce qui
   borne le nombre de tuiles z12 téléchargées.
3. **Grille possédée** (z14 + z17) via l'API Squadrats, avec cache mémoire par tuile.
4. **Yardinho + pondération.** BFS multi-source depuis la frontière du yardinho à travers les
   cases non possédées : chaque case neuve reçoit une profondeur (1 = collée au yardinho) puis un
   poids décroissant. Une grande tache vierge loin de tout a un poids plancher et n'attire plus
   l'algorithme — c'est le correctif central par rapport à l'ancienne « densité de cases neuves ».
5. **Candidats de départ** : la position de l'utilisateur + les clusters de frontière (agrégation
   par blocs de ~800 m, fenêtre 3×3) atteignables sous le plafond voiture.
6. **Passe A, hors réseau** : une boucle estimée par candidat, classement par efficacité estimée.
   Seuls les 3 meilleurs (départ local toujours inclus) consomment des appels de routage.
7. **Passe B, réseau** : trajet voiture réel (l'extrémité du trajet, accrochée au réseau routier
   par Valhalla, devient le point de départ de course), puis boucle routée en profil piéton.
   Le facteur de détour vol-d'oiseau→réel est **recalibré après chaque routage** pour remplir le
   budget : en zone urbaine dense il vaut ~1,75, pas 1,5. Sans ce recalibrage la boucle rendait
   7 km là où l'utilisateur avait 15 km de budget.
8. **Nettoyage des aller-retours** (`lib/trackCleanup.js`) : la géométrie routée est débarrassée
   de ses demi-tours stériles avant d'être notée (voir plus bas). Le comptage de cases et la
   distance annoncée portent donc sur la trace réellement livrée.
9. **Sélection** : plafond voiture (dur) + biais local — un départ en voiture doit marquer au moins
   1,4 × le score du départ local pour être seulement envisagé.

### Construction de la boucle (`loopBuilder.js`)

Insertion gloutonne par ratio « valeur gagnée / mètres ajoutés », puis 2-opt et or-opt pour
raccourcir le tour, puis **nouvelle passe d'insertion sur le budget ainsi libéré** (2 rounds).
La valeur est mesurée par échantillonnage du tracé tous les 60 m, donc les cases traversées
gratuitement entre deux waypoints comptent. Entièrement hors réseau : aucun appel Valhalla n'est
dépensé tant que la boucle n'est pas stabilisée.

Les boucles longues dépassent la limite de 20 `locations` par requête Valhalla : `routeChunked()`
découpe en tronçons avec recouvrement et recolle le résultat (jusqu'à 36 waypoints).

L'insertion refuse les nœuds sous `MIN_VALUE_PER_METER` (une fois la boucle formée) : mieux vaut
rendre une boucle plus courte que le budget que d'aller chercher une case résiduelle à 500 m de
détour. C'est ce qui produisait les aller-retours.

### Nettoyage des aller-retours (`lib/trackCleanup.js`)

Un waypoint tombe régulièrement en impasse (rue en cul-de-sac, allée de lotissement) : Valhalla y
va et en revient par le même chemin, et la trace contient littéralement la même séquence de points
à l'endroit puis à l'envers. `pruneDeadEndSpurs()` coupe entre deux passages par le même point
(la trace reste continue et fermée) quand le morceau ne couvre **aucune case qu'il soit seul à
couvrir**, ou trop peu au regard des mètres qu'il coûte.

Calibrage de `DEFAULT_MIN_SPUR_VALUE_PER_METER` (0,0018) : une case z17 fait ~200 m sous nos
latitudes, donc une antenne de L mètres ramène au mieux L/200 cases pour 2L mètres courus, soit
0,0025 au poids maximum — c'est le plafond structurel du genre. Le seuil est placé juste en dessous :
on garde les antennes qui vont chercher de la frontière, on coupe le reste. Deux garde-fous
empêchent de confondre un aller-retour parasite avec un vrai lobe de boucle : jamais plus de 1,5 de
valeur sacrifiée d'un coup, jamais plus de 40 % de la boucle.

Sur un cas réel (boucle de 4,1 km à Rouen) : 3 demi-tours retirés, 608 m de moins, **zéro case
perdue**.

### Où régler le comportement

Toutes les constantes sont en tête de `planner.js` :

| Constante | Effet |
|---|---|
| `DRIVE_GAIN_THRESHOLD` | Force du biais local (1,4 = un départ en voiture doit faire +40 %). |
| `ISOLATED_SQUARE_VALUE` | Valeur d'une case neuve non rattachée au yardinho (0,25). |
| `MIN_MEANINGFUL_RUN_MINUTES` | Sous ce temps de course résiduel, sortir la voiture est refusé. |
| `RUN_SELECTION_RADIUS_FACTOR` | Rayon de sélection des cases par rapport au budget de distance. |
| `BUDGET_MIN_FILL` / `BUDGET_MAX_OVERRUN` | Fenêtre de remplissage acceptable du budget de course. |
| `MIN_VALUE_PER_METER` (`loopBuilder.js`) | Rentabilité minimale d'une insertion de waypoint. |
| `DEFAULT_MIN_SPUR_VALUE_PER_METER` (`lib/trackCleanup.js`) | Sévérité de la coupe des aller-retours. |
| `connectivityWeight()` (`lib/yardinho.js`) | Vitesse de décroissance du poids avec la distance à la frontière. |

## Limites connues / pistes d'amélioration

- Le serveur Valhalla de démo public n'a pas de SLA : en cas d'indisponibilité prolongée,
  remplacer `VALHALLA_URL` par une instance auto-hébergée (OSRM/Valhalla).
- L'hypothèse de symétrie aller/retour en voiture (même durée) est une simplification.
- Les points de départ candidats sont des clusters de frontière, pas de vrais parkings (aucune
  dépendance Overpass ajoutée). Le point retenu est cependant l'extrémité du trajet voiture calculé
  par Valhalla, donc un endroit réellement accessible en voiture.
- La croissance du yardinho est mesurée sur la grille téléchargée, tronquée au rayon de recherche :
  fiable pour comparer des plans entre eux, mais ce n'est pas une taille de yardinho absolue.
- L'heuristique d'insertion optimise la couverture de cases, pas l'agrément du parcours : un tracé
  peut repasser par une même rue si c'est le seul moyen d'atteindre un secteur.
