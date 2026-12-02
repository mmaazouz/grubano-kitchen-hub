# Crons — état de référence (S0-4, documenté sans modification)

Trois couches distinctes. Rien n'a été modifié pendant le Sprint 0.

## 1. Scripts cron versionnés (`scripts/cron/`) ✅

Déployés sur le serveur par les workflows de deploy (seul `scripts/cron/*.js`
est shippé — jamais le reste de `scripts/`, cf. `deploy-staging.yml`).

| Script | Rôle | Cible |
|---|---|---|
| `scripts/cron/ledger-check-probe.js` | Sonde de cohérence du ledger (lecture seule) + alerte email si écart | `/api/admin/ledger/check` |
| `scripts/cron/monthly-invoices.js` | Factures de commission du mois précédent | `/api/admin/invoices/generate` |
| `scripts/cron/creator-earnings-mature.js` | Maturation des gains créateurs | `/api/admin/creator-earnings/mature` |

Env requis par ces scripts : `SITE_URL`, `INTERNAL_CRON_TOKEN`, `ALERT_EMAIL`,
`SMTP_HOST/USER/PASS` (noms seulement — valeurs dans `.env.local` serveur /
GitHub Secrets).

## 2. Crontab cPanel (serveur o2switch) ✅ RELEVÉ SERVEUR 26-27/07/2026

**Source : relevé `crontab -l` effectué par Mohammed en cPanel Terminal les
26-27/07/2026** (clôture M7). C'est la référence versionnée du seul morceau
d'ops qui ne vivait pas dans le repo. 3 jobs actifs, sorties dans `~/logs/` :

```cron
# Relevé serveur 26-27/07/2026 — 3 jobs actifs, logs dans ~/logs/
30 6 * * * node scripts/cron/creator-earnings-mature.js   # quotidien 06:30
0  7 * * * node scripts/cron/ledger-check-probe.js        # quotidien 07:00
0  8 1 * * node scripts/cron/monthly-invoices.js          # mensuel, le 1er 08:00
```

> ℹ️ V4-3 — Le bloc ci-dessus est la PHOTO du crontab serveur (il fonctionne tel
> quel dans l'environnement cron de cPanel). En revanche, pour toute commande
> `node` tapée À LA MAIN dans le Terminal cPanel, `node` n'est PAS dans le PATH :
> utilisez le chemin complet `/home/deyi0010/nodevenv/app.grubano.com/24/bin/node`
> (production : `/home/deyi0010/nodevenv/grubano.com/24/bin/node`).

Écarts vs les hypothèses documentées précédemment (modèle indicatif retiré) :
- Horaires réels ≠ modèle deviné (le modèle supposait 03:20/03:25/07:00) —
  **le relevé fait foi**.
- ⚠️ **Doublon programmé au go-live** : le groupe `daily` de `cron.yml`
  (GitHub, `20 3 * * *` UTC) exécute AUSSI `ledger-check-probe.js` +
  `creator-earnings-mature.js`, et son groupe `monthly` (`0 7 1 * *` UTC)
  exécute AUSSI `monthly-invoices.js`. Tant que `cron.yml` n'est pas sur
  `main`, seul le crontab cPanel tourne. Le jour où `cron.yml` s'active,
  ces 3 jobs tourneront DEUX fois par période (idempotents par conception,
  mais bruit d'alertes/emails doublé) → décision go-live : couper l'un des
  deux schedulers pour ces 3 jobs.

## 3. Workflow GitHub `cron.yml` ✅ (inerte en schedule tant que pas sur `main`)

`.github/workflows/cron.yml` (WP-OPS-01) orchestre les jobs périodiques via la
variable de repo `CRON_TARGET_BASE_URL` (jamais de défaut prod ; guard qui
échoue si absente). **GitHub ne déclenche `schedule` que depuis la branche par
défaut (`main`)** → tant que le fichier n'y est pas, seul `workflow_dispatch`
fonctionne. Chaque job est idempotent et no-op quand son flag est OFF.

| Groupe | Cadence | Actions |
|---|---|---|
| ~~frequent~~ | — | **RETIRÉ (P0-07)** — le groupe horaire `POST /api/email-agent` a été supprimé de `cron.yml` par décision fondateur : automatisation à effet externe (emails rédigés par LLM envoyés à de vrais clients/créateurs/restaurateurs) sans validation humaine. |
| sweep | `*/20 * * * *` | `POST /api/logistics/positions/sweep` (rétention géoloc, no-op flags OFF) + `POST /api/admin/orders/confirm-sweep` (P0-42 — rattrapage serveur des confirmations de commande payée : idempotent via sendOnce, mêmes triggers+dedupeKey que /confirm ; contenus transactionnels FIXES B1/B2, pas l'email-agent LLM de P0-07) |
| daily | `20 3 * * *` | `ledger-check-probe.js` + `creator-earnings-mature.js` + `POST /api/admin/creator-payouts/run` + `POST /api/admin/onboarding-nudges/run` + `GET /api/admin/reconcile-ghost-orders` (read-only) + `GET /api/admin/claims/stale-alerts` (P0-39 — read-only, UNE alerte idempotente par réclamation en retard, aucune action auto : remplace la VISIBILITÉ que l'auto-approbation retirée assurait, jamais sa décision) — **`POST /api/admin/claims/auto-approve` RETIRÉ (P0-07)** : auto-approbation des réclamations en timeout 24 h **et remboursement**, sans admin dans la boucle. |
| monthly | `0 7 1 * *` | `monthly-invoices.js` + `POST /api/admin/franchise-settlements/run` |

## 4. Routes cron-appelables SANS scheduler actif ✅ (le « trou » constaté)

13 routes lisent `CRON_SECRET` ou `INTERNAL_CRON_TOKEN` (les 11 du relevé Sprint 0 + `confirm-sweep` P0-42 + `claims/stale-alerts` P0-39). Couverture :

| Route | Scheduler |
|---|---|
| `/api/email-agent` | **AUCUN scheduler (P0-07)** — job `frequent` retiré de cron.yml. La route existe toujours et reste appelable avec `CRON_SECRET`, mais plus rien ne la déclenche automatiquement. |
| `/api/logistics/positions/sweep` | cron.yml (sweep) — inerte hors `main` |
| `/api/admin/orders/confirm-sweep` | cron.yml (sweep, P0-42) — inerte hors `main` ; appelable aussi en session ADMIN |
| `/api/admin/claims/stale-alerts` | cron.yml (daily, P0-39) — inerte hors `main` ; appelable aussi en session ADMIN |
| `/api/admin/ledger/check` | script + cPanel crontab ✅ actif |
| `/api/admin/creator-earnings/mature` | script + cPanel crontab ✅ actif |
| `/api/admin/invoices/generate` | script + cPanel crontab ✅ actif |
| `/api/admin/claims/auto-approve` | **AUCUN scheduler (P0-07)** — step retiré du groupe `daily`. Route et lib intactes : un admin peut encore la déclencher délibérément, mais elle n'est plus planifiée. |
| `/api/admin/creator-payouts/run` | cron.yml (daily) — inerte hors `main` |
| `/api/admin/onboarding-nudges/run` | cron.yml (daily) — inerte hors `main` |
| `/api/admin/reconcile-ghost-orders` | cron.yml (daily) — inerte hors `main` |
| `/api/admin/franchise-settlements/run` | cron.yml (monthly) — inerte hors `main` |
| `/api/admin/refunds/run` | **AUCUN scheduler nulle part** (moteur refunds, flag OFF) |

Conséquence opérationnelle : aujourd'hui seuls les 3 crontabs cPanel tournent
réellement. Le reste ne s'exécute que si quelqu'un dispatch `cron.yml` à la
main. La mise sur `main` de `cron.yml` (au go-live) activera les schedules —
c'est une **décision volontaire**, pas un effet de bord.

> Décision hors périmètre Sprint 0 : brancher un scheduler sur
> `/api/admin/refunds/run` n'a de sens qu'après l'arbitrage REFUNDS.

## 5. Note pré-production — préflight final Phase 2 (2026-09-05, faits)

- **Où tourne quoi.** `cron.yml` n'existe **que sur `develop`** (`git diff origin/main develop -- .github/workflows/cron.yml` = +172 lignes) → aucun `schedule` GitHub ne tourne (les 3 runs listés sont des pushes `develop` sortis en no-op/failure 0 s par le garde). **Seul le crontab cPanel tourne** (relevé §2) : `ledger-check-probe.js` 07:00, `creator-earnings-mature.js` 06:30, `monthly-invoices.js` le 1er 08:00. Ces scripts chargent `../../.env.local` (lecteur **laxiste** maison : trim, dernière occurrence) et appellent `SITE_URL` (**défaut `https://www.grubano.com` = PRODUCTION** si `SITE_URL` n'est pas défini dans l'env de l'app d'où ils tournent) avec `X-Internal-Token`. → **NOT MEASURED** : depuis quel répertoire (`~/app.grubano.com` ou `~/grubano.com`) le crontab lance ces scripts et vers quelle base ; l'opérateur v4 lit la queue de `~/logs/*ledger*` (statuts seuls).
- **Compatibilité develop/staging.** Les routes appelées existent sur develop et sur main ; le contrat d'auth (`X-Internal-Token` brut, comparaison constante, lecture `process.env` à la requête) est identique. Aucun code `main` n'est exécuté contre la base staging par ce préflight.
- **Jobs argent en bêta.** `creator-payouts/run`, `franchise-settlements/run`, `claims/*`, `refunds/run` : tous **gatés par flag OFF** (403 `{gated:true}` avant toute écriture) et, sauf `creator-earnings/mature` + `ledger-check-probe` + `monthly-invoices` (crontab cPanel), **aucun scheduler actif**. `refunds/run` n'a **aucun** scheduler nulle part.
- **Doublon au go-live** (inchangé) : la mise de `cron.yml` sur `main` doublerait les 3 jobs cPanel → couper l'un des deux schedulers (décision fondateur).
- **Token.** Le 401 du ledger-check (préflight v3) frappe aussi le probe cPanel quotidien s'il vise `app.grubano.com` → alerte e-mail `[LEDGER PROBE] HTTP 401` attendue dans `~/logs` (à lire, pas à supposer). Contrat cible : `RUNTIME-SECRET-SOURCE-MATRIX.md`.

## 5. P0 OPÉRATIONNEL 2026-09-05 — notification restaurant « nouvelle commande » SANS navigateur ✅

Constat : `order_confirmation` + `resto_order_received` ne partaient que via le POLL du navigateur client
(`POST /api/orders/[id]/confirm`) ; le rattrapage serveur `confirm-sweep` n'avait AUCUN scheduler actif
(`cron.yml` inerte : la branche par défaut distante `main` = arbre Lovable sans workflows ; crontab cPanel sans
job commande ; un cron HTTP tomberait sur la divergence `INTERNAL_CRON_TOKEN` fichier ≠ runtime, 401 mesuré v3).

Correctif : **scheduler IN-PROCESS** (`lib/order-notification-scheduler.ts`, démarré par `instrumentation.ts` →
`register()` à chaque démarrage de processus Next, `experimental.instrumentationHook`) qui appelle
`sweepUnconfirmedPaidOrders()` directement (sans HTTP, sans token) 10 s après le démarrage puis toutes les 60 s.
Production seulement ; kill-switch `ORDER_NOTIFY_SWEEP_DISABLED=true` ; idempotence = claim `EmailDispatch @@unique` ;
retry borné (backoff 1→2→5→10→20→30 min, abandon après 8 échecs + marqueur durable + 1 alerte admin
`admin_email_giveup`) ; battement `~/.grubano/order-notify-heartbeat.json`. Contrat complet :
`docs/ops/ORDER-NOTIFICATION-RELIABILITY.md`. Le job `sweep-order-emails` de `cron.yml` et la route admin restent
utilisables (redondance idempotente) mais ne sont plus le mécanisme de fiabilité.

## 5. R107 — résultats attendus par appel (cron.yml ne peut plus être « faux vert »)

Décision fondateur 2026-12-01 : **GitHub (`cron.yml`) est le scheduler UNIQUE cible** pour
`ledger-check-probe`, `creator-earnings-mature` et `monthly-invoices`. **Les lignes cPanel
(§2) restent ACTIVES tant que le fondateur n'a pas autorisé la bascule** : jusque-là, ces trois
tâches tournent deux fois par période (idempotent, mais alertes/mails doublés).

Avant R107, `curl` sans `--fail` et `node X.js || echo` rendaient tous les jobs verts quoi que
réponde le serveur (constaté le 2026-12-01 : creator-earnings 404, invoices 409, creator-payouts
404, franchise-settlements 404, tous verts). Désormais chaque appel passe par
`scripts/cron/cron-http-call.js` (une spec par endpoint ; re-valide `BASE` avec le garde ; ne
suit pas les redirections ; imprime UNE ligne, jamais le corps/en-têtes/token) puis par
`scripts/cron/cron-step.js`. Classification dans `scripts/cron/cron-outcome.js`.

**Codes de sortie** : `0` ok · `1` erreur réelle (step ROUGE) · `3` désactivé par design
(flag OFF, réponse prédéfinie EXACTE ; step vert + annotation `::warning title=cron <nom>::`) · `4`
bloqué par règle métier documentée (step vert + même annotation). cPanel redirige vers un log (`>> log 2>&1`) : 3 et 4 y sont inoffensifs.

| Tâche | Endpoint | ok | disabled (exit 3) | blocked (exit 4) | error (exit 1) |
|---|---|---|---|---|---|
| positions-sweep | POST `/api/logistics/positions/sweep` (Bearer CRON_SECRET) | 200 (no-op flags OFF) | — | — | tout le reste |
| orders-confirm-sweep | POST `/api/admin/orders/confirm-sweep` | 200 | — | — | tout le reste |
| creator-payouts | POST `/api/admin/creator-payouts/run` | 200 | 404 avec le corps EXACT `{"error":"Not found"}` (CREATOR_ENABLED off) | — | tout autre 404/409, 401, **tout 403 (y compris `{gated:true}`)**, 429, 400, 5xx, HTML, réseau |
| onboarding-nudges | POST `/api/admin/onboarding-nudges/run` | 200 | 200 `{gated:true}` | — | tout le reste |
| reconcile-ghost-orders | GET `/api/admin/reconcile-ghost-orders` | 200 | — | — | tout le reste |
| claims-stale-alerts | GET `/api/admin/claims/stale-alerts` | 200 | 200 `{enabled:false}` | — | tout le reste |
| claims-reconcile-refunds | POST `/api/admin/claims/reconcile-refunds` | 200 | — | — | tout le reste |
| franchise-settlements | POST `/api/admin/franchise-settlements/run` | 200 | 404 avec le corps EXACT `{"error":"Not found"}` (FRANCHISE_ENABLED off) | — | idem creator-payouts |
| ledger-check-probe.js | GET `/api/admin/ledger/check` | 200 (`ok:false` → mail d'alerte du script, exit 0) | — | — | tout non-200 |
| creator-earnings-mature.js | POST `/api/admin/creator-earnings/mature` | 200 | 404 avec le corps EXACT `{"error":"Not found"}` (CREATOR_ENABLED off) → exit 3 | — | tout le reste |
| monthly-invoices.js | POST `/api/admin/invoices/generate` | 200 | — | 409 `code: "legal_identity_incomplete"` → exit 4 | tout le reste (un autre 409 = erreur) |

**Règles fondateur 2026-12-01.** Un 404 n'est toléré (« disabled ») que pour une tâche volontairement
désactivée ET un corps prédéfini EXACT : objet JSON dont les clés propres sont exactement `{error}` avec la
valeur exactement `"Not found"` (`{"error":"Not found","x":1}`, `{"error":"not found"}`, page HTML, corps vide
→ ERREUR). Seules `creator-payouts`, `franchise-settlements` et `creator-earnings-mature` le tolèrent.
Un 409 n'est toléré (« blocked ») que sur `invoices-generate` avec `code === "legal_identity_incomplete"`.
Tout autre 404/409, 401, **tout 403 (y compris `{"gated":true}`)**, 5xx, HTML, réponse inattendue = ERREUR
(exit 1, step rouge). Seuls restent « disabled » deux 200 : `{gated:true}` (onboarding-nudges) et
`{enabled:false}` (claims-stale-alerts).

Consequence: if CREATOR_ENABLED / FRANCHISE_ENABLED is turned on while CREATOR_PAYOUT_ENABLED / FRANCHISE_SETTLEMENT_ENABLED stays off, the route answers 403 gated and the step goes RED by founder decision (2026-12-01) — turn both on together or accept the red.

**Concurrence** : plus de groupe au niveau workflow (un run « pending » plus récent REMPLAÇAIT un
run pending plus ancien du même groupe : un sweep */20 pouvait annuler un daily/mensuel en
attente). Groupes par job, `cancel-in-progress: false` : `grubano-cron-sweep-positions`, `grubano-cron-sweep-order-emails` (timeout 5 min chacun), `grubano-cron-daily`, `grubano-cron-monthly`. `daily` et `monthly` : `timeout-minutes: 15` ;
les steps suivant le premier ont `if: !cancelled()` pour qu'un échec ne masque pas les autres
(le job reste ROUGE).

**Succès strict** : un 200 n'est « ok » que si le corps est un OBJET JSON (HTML, texte, tableau → erreur) et
porte le marqueur de la route : `ok === true` (booléen strict) pour sweep, confirm-sweep, creator-payouts,
onboarding-nudges, ghost-orders, stale-alerts, reconcile-refunds, franchise-settlements, creator-earnings ;
tableau `invoices` pour invoices/generate. (La spec `ledger-check` de `cron-http-call.js` n'est appelée par
aucun step : `ledger-check-probe.js` fait son propre appel HTTP et sa propre classification.) `gated` doit être
le booléen `true`. Sorties disabled/blocked = annotation `::warning title=cron <nom>::<nom> → HTTP <code> (<kind>: <raison>)`
(visible dans le résumé du run, avec le nom de la tâche ET la raison ; jamais le corps).

**« disabled » ≠ authentification vérifiée** : sur creator-payouts, franchise-settlements, creator-earnings,
onboarding-nudges et stale-alerts, le test du drapeau précède le contrôle du jeton. Un jeton faux ou expiré y
apparaît donc « disabled » (vert + warning) tant que le flag est off. Il est détecté par confirm-sweep, ghost-orders et reconcile-refunds
(même jeton, non gatés) qui passent alors au rouge dans le même run.

**Production refusée aussi au niveau step** : les jobs ne transmettent PAS `CRON_ALLOW_PRODUCTION` à la
re-vérification par step (`cron-http-call.js`, scripts) ; même si le job `guard` acceptait l'attestation, aucun
step n'appellerait la production (fail-safe délibéré : des crons production exigeraient un changement de code explicite).

## 6. Ordonnanceur cPanel (option A, 2026-12-02)

**Décision fondateur 2026-12-02 (option A)** : le `schedule` GitHub Actions est inutilisable pour ce dépôt (nov. 2026 : 5 % des ticks `*/20` exécutés, quotidien en retard de 7 à 18 h). **Les crons cPanel o2switch deviennent le SEUL ordonnanceur.** `.github/workflows/cron.yml` n'a plus de `schedule:` : il reste un **secours manuel** (`workflow_dispatch`, groupes all/daily/monthly/sweep).

Les 3 lignes cPanel existantes (§2 : `ledger-check-probe` 07:00, `monthly-invoices` le 1er 08:00, `creator-earnings-mature` 06:30) **ne changent pas**.

Les tâches HTTP qui ne tournaient que sur GitHub sont lancées par `scripts/cron/cpanel-run.js <tâche>` (livré par le deploy avec `scripts/cron/*.js`). Il lit `<app>/.env.local` (même lecteur que `server.js` : CRLF, guillemets, variable déjà posée gagne) dans un objet privé, prend `CRON_TARGET_BASE_URL` sinon `NEXTAUTH_URL`, la passe au garde existant `cron-target-guard.js` (staging https sans chemin ; **production refusée**, `CRON_ALLOW_PRODUCTION` jamais lu), puis exécute le même appel et le même contrat de sortie que le step du workflow (0 = ok, disabled/blocked = 0 + `::warning`, sinon 1). Verrou par tâche `tmp/cron-locks/<tâche>.lock` (périmé après 15 min ; un second lancement concurrent sort en 0 avec « skipped: previous run still active »). Chaque ligne de sortie est préfixée `<ISO UTC> <tâche>` ; jamais de jeton, d'en-tête, de corps ni d'environnement.

### Crontab proposé (horloge serveur UTC+1, minutes décalées pour éviter les pics)

```cron
# Sweeps (toutes les 20 min, décalés l'un de l'autre et des :00/:20/:40)
7,27,47 * * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js positions-sweep >> /home/deyi0010/logs/cron-positions-sweep.log 2>&1
9,29,49 * * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js orders-confirm-sweep >> /home/deyi0010/logs/cron-orders-confirm-sweep.log 2>&1
# Quotidiens HTTP (à partir de 04:20 heure serveur, espacés de 10 min)
20 4 * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js creator-payouts >> /home/deyi0010/logs/cron-creator-payouts.log 2>&1
30 4 * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js onboarding-nudges >> /home/deyi0010/logs/cron-onboarding-nudges.log 2>&1
40 4 * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js reconcile-ghost-orders >> /home/deyi0010/logs/cron-reconcile-ghost-orders.log 2>&1
50 4 * * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js claims-stale-alerts >> /home/deyi0010/logs/cron-claims-stale-alerts.log 2>&1
0 5 * * *   cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js claims-reconcile-refunds >> /home/deyi0010/logs/cron-claims-reconcile-refunds.log 2>&1
# Mensuel (le 1er, après monthly-invoices 08:00)
20 8 1 * *  cd /home/deyi0010/app.grubano.com && /home/deyi0010/nodevenv/app.grubano.com/24/bin/node scripts/cron/cpanel-run.js franchise-settlements >> /home/deyi0010/logs/cron-franchise-settlements.log 2>&1
```

Notes :
- Créer les fichiers de log **en 0600 avant** la première exécution (`umask 077; touch ~/logs/cron-<tâche>.log`) : `>>` les créerait sinon avec le umask par défaut.
- `.env.local` doit rester en 0600 (le lanceur avertit sur POSIX si le mode est plus large, sans échouer).
- Les secrets requis dans `.env.local` : `CRON_SECRET` (positions-sweep, Bearer), `INTERNAL_CRON_TOKEN` (les autres, `X-Internal-Token`), `NEXTAUTH_URL` ou `CRON_TARGET_BASE_URL` (staging).
- Le tableau des tâches vit **uniquement** dans `cpanel-run.js` ; `tests/r118-cpanel-run.test.ts` le compare au `cron.yml` (méthode, chemin, auth, spec) pour qu'ils ne dérivent pas.
- **RIEN ne doit être ajouté au crontab cPanel sans une autorisation fondateur séparée** : ce bloc est une proposition, il n'a pas été installé. Ne pas activer en même temps un `schedule` GitHub (doublon).
