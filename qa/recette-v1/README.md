# Recette V1 — outillage

Trois outils, une matrice. Rien ici ne touche à `lib/`, `messages/`, `prisma/`, `scripts/`, `public/` ni `package.json`.

| Fichier | Rôle | Où il tourne |
|---|---|---|
| `matrix.json` | liste unique des 42 cas (bloc, objectif, modes, tests, sondes, preuve attendue, gravité) | — |
| `run-local.mjs` | exécute les tests vitest de la matrice par lots et écrit la matrice PASS/FAIL | poste local, sans réseau ni base |
| `probe-live.mjs` | sondes HTTP en lecture seule (GET, sans cookie) d'un build qui tourne | local, ou staging avec `--staging` |
| `console/ab-observer.js` | observateur A→B à coller dans la console DevTools pendant la recette humaine | navigateur du testeur |

Chaque outil est lui-même testé (`tests/recette-v1/probe-live.test.ts`, `ab-observer.test.ts`, `matrix-runner.test.ts`), y compris des variantes cassées qui doivent le faire passer au rouge.

## 1. Recette locale (automatique)

```bash
node qa/recette-v1/run-local.mjs
```

- Options : `--case R-S2,R-K1`, `--dry-run`, `--batch 8`, `--max-forks 2`, `--probe <rapport.json>`.
- Sortie : `qa/recette-v1/out/recette-local-<sha>.md` et `.json` (ignorés par git).
- Un fichier absent, vide, en erreur ou en échec rend le cas **FAIL**, jamais « ignoré ».
- Un cas qui demande encore un humain ou une sonde reste **PARTIEL**.

## 2. Sondes live (lecture seule)

```bash
node qa/recette-v1/probe-live.mjs --base http://localhost:3000
```

Sur la staging, seulement après la bascule et sur décision explicite (chaque GET peut réveiller une app arrêtée) :

```bash
node qa/recette-v1/probe-live.mjs --base https://app.grubano.com --staging --expect-commit e3bc0177 --restaurant <id établissement de recette>
```

- La production est toujours refusée. Tout autre hôte aussi.
- Le rapport garde statuts, en-têtes de cache, noms de clés JSON et booléens. Jamais une adresse, une coordonnée, un e-mail ni un corps de réponse.
- Fusion dans la matrice : `node qa/recette-v1/run-local.mjs --probe qa/recette-v1/out/probe-….json`.

## 3. Recette humaine (navigateur)

1. Ouvrir la page de A, coller `console/ab-observer.js` dans la console.
2. `__recette.sentinels(['QA-A-SENT-<jjmm>', 'GR-xxxxxx'])`.
3. Basculer de compte dans un autre onglet du même profil.
4. `__recette.report()`, puis `copy(__recette.json())` dans le rapport.

Le verdict est FAIL si, après la bascule, une sentinelle de A reste visible plus de 2 s, un `GET /api/orders/…` répond 200, un `POST …/pay` est émis ou un `GET /api/claims` est émis. L'observateur ne fait aucune requête, ne lit aucun corps, cookie ni valeur de stockage.

Règles de preuve : jamais de HAR, jamais la réponse de `/pay`, captures recadrées sans e-mail.
