# R101 — Réservation atomique des points de fidélité (option (a), validée par le fondateur le 2026-11-30)

> Statut : implémenté en local, non déployé. **Aucune migration** (le champ `LoyaltyTransaction.type` est
> libre et l'index unique `(sourceEventId, type)` existe déjà). Aucun montant, taux, plafond ni règle
> commerciale modifié ; `lib/refund.ts` intact ; `resolveLoyaltyCredit` inchangé.

## 1. Modèle
Une seule ligne `LoyaltyTransaction` par commande, clé `sourceEventId = 'redeem:<orderId>'`. Seul son `type`
change, toujours par compare-and-set (`updateMany … WHERE type = <état attendu>`) :

| Transition | Où | Garantie |
|---|---|---|
| (aucune) → `redeem_hold` | `POST /api/orders`, transaction unique : décrément gardé `pointsBalance >= n` + ligne + colonnes de crédit de la commande | jamais au-delà du solde disponible ; deux commandes concurrentes ne réservent jamais les mêmes points ; échec ⇒ commande à prix plein, rien de réservé |
| `redeem_hold` → `redeem` | webhook `payment_intent.succeeded`, après contrôle devise `eur` + montant encaissé ≥ total + `paymentStatus='paid'` | consommation exactement une fois (rejeu ⇒ `already`) |
| `redeem_hold` → `redeem_hold_released` + ré-crédit | balayage : commande expirée/annulée **non réglée**, ou `awaiting_payment` > 24 h non réglée | restitution exactement une fois ; impossible après consommation |
| `redeem_hold_released` / commande historique → `redeem` | paiement arrivé après restitution, ou commande créée avant R101 | décrément gardé ; solde insuffisant ⇒ rien n'est écrit + `MONEY REVIEW` (jamais de solde négatif) |

Transactions en **READ COMMITTED** + nouvelle tentative bornée (10, backoff exponentiel plafonné) sur
P2034 / 1020 / 1213 uniquement : MariaDB ≥ 11.6 active `innodb_snapshot_isolation` (erreur 1020 sous
concurrence, découverte par la preuve MariaDB réelle).

## 2. Échec / annulation / expiration
- `payment_intent.payment_failed` n'est **pas** terminal chez Stripe (le PI se réessaie) : aucune restitution.
- `payment_intent.canceled` : **pas** de restitution, car `/api/orders/[id]/pay` annule le PI courant lors d'un
  nouvel essai — restituer ici rendrait les points d'une commande sur le point d'être payée.
- La restitution se fait par le balayage (même délai de 24 h que l'expiration paresseuse existante), déclenché
  par la page commandes du restaurant et, pour le client, juste avant le calcul du crédit d'une nouvelle
  commande. Un paiement arrivant après restitution re-consomme (garde de solde).
- Une commande **réglée** (`paid`, `refunded`, `reconcile_manual`) n'est jamais expirée ni restituée
  (correctif aussi appliqué à l'expiration paresseuse existante, qui pouvait masquer une commande payée).

## 3. Remboursements
Base « points dépensés » = `min(Order.pointsRedeemed, points réellement consommés)` dans
`lib/loyalty-refund-apply.ts`, le détecteur de dérive `lib/loyalty-prorata.ts` et le script opérateur
`scripts/server/phase2-refund-gate.js` : un remboursement ne restitue jamais des points non consommés
(ferme l'inflation des commandes « fantômes »). Après une consommation, les remboursements déjà connus en
base sont rejoués (`replayLoyaltyProrata`, idempotent).
Effet visible sur données existantes : une commande historique dont le débit avait échoué et dont un
remboursement antérieur avait restitué les points verra cette sur-restitution corrigée à la prochaine
convergence.

## 4. Webhook
- Devise ≠ `eur` ⇒ non confirmé, `MONEY REVIEW`, 200, aucune consommation.
- Échec de consommation sur le chemin payé ⇒ `[LOYALTY MISS]` + **500** (Stripe renvoie ; le renvoi passe par
  le chemin de rejeu qui reconsomme de façon idempotente). Surveillance : des 500 répétés peuvent conduire
  Stripe à désactiver l'endpoint.

## 5. Déploiement / rollback
- Pas de migration. Roll-forward recommandé.
- **Rollback (revenir au code R100) — application ARRÊTÉE (maintenance + endpoint webhook désactivé) pendant
  le SQL, puis sauvegarde vérifiée, puis seulement l'ancien code. Exécuter AVANT de relivrer l'ancien code**, sinon l'ancien webhook
  débiterait une seconde fois les commandes ayant une réservation (il ne connaît que `redeem`) :
```sql
-- 1) Réservations de commandes PAYÉES : les marquer consommées (l'ancien code les voit comme débitées).
UPDATE `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId
SET lt.type = 'redeem'
WHERE lt.type = 'redeem_hold' AND o.paymentStatus = 'paid';
-- 2) Toutes les autres (non payées, fantômes reconcile_manual/refunded) : restituer puis clore.
START TRANSACTION;
UPDATE `LoyaltyCustomer` lc JOIN (
  SELECT lt.customerId, SUM(-lt.points) AS pts FROM `LoyaltyTransaction` lt
  JOIN `Order` o ON o.id = lt.orderId
  WHERE lt.type = 'redeem_hold' AND (o.paymentStatus IS NULL OR o.paymentStatus <> 'paid')
  GROUP BY lt.customerId) h ON h.customerId = lc.id
SET lc.pointsBalance = lc.pointsBalance + h.pts;
UPDATE `LoyaltyTransaction` lt JOIN `Order` o ON o.id = lt.orderId
SET lt.type = 'redeem_hold_released'
WHERE lt.type = 'redeem_hold' AND (o.paymentStatus IS NULL OR o.paymentStatus <> 'paid');
COMMIT;
```
  Sauvegarde vérifiée avant. Prouvé sur MariaDB 12.3 jetable (`tests/r101-mariadb-proof.test.ts`, idempotent) ;
  **NON PROUVÉ** sur une base réelle. Réservations orphelines (commande supprimée) : non couvertes par ce SQL
  (JOIN) — à traiter par le balayage avant rollback.

### 5-bis. Opérateur gardé (R117-B)
Le SQL ci-dessus est exécutable par `scripts/server/r101-staging-rollback.js` (CommonJS, dry-run par défaut, mêmes gardes
que `r99-staging-migrate.js`) : refus production, base `*_staging` nommée par `R101_ROLLBACK_CONFIRM_DB`, `--apply` exige
`R101_APP_STOPPED=yes` et une sauvegarde `staging-backup.js` vérifiée (`R101_BACKUP_FILE` + `R101_BACKUP_SHA256`), une seule
transaction READ COMMITTED verrouillant d'abord les réservations (deux exécutions concurrentes ne restituent jamais deux fois),
puis contrôle `COUNT(type='redeem_hold') = 0` (sinon exit 1 : réservations orphelines non couvertes par le SQL).
Ordre : maintenance + webhook TEST coupé -> sauvegarde -> dry-run -> `--apply` -> ancien code. Preuve : `tests/r117-r101-rollback-operator.test.ts`.

## 6. Limites
- Le balayage est **global** : l'affichage de `/orders` d'un restaurant peut expirer les commandes non payées
  > 24 h d'autres restaurants et restituer leurs points (aucune donnée renvoyée, jamais une commande réglée).
  Écriture inter-tenant voulue ; coût : jusqu'à 1000 réservations lues par affichage → déplacer vers un cron.
- Commande fantôme dont la consommation a échoué : la réservation est restituée ; si l'admin conserve le
  paiement, le client garde remise + points. Seul signal : `[LOYALTY MISS]` → à intégrer à la routine de
  réconciliation.
- Remboursement traité avant une confirmation qui n'arrive jamais : les points restent réservés jusqu'au
  balayage si la commande n'est pas réglée ; si elle l'est, la réservation reste active (pas de restitution
  automatique) → requête de contrôle : `SELECT … WHERE type='redeem_hold'` sur commandes réglées.
- PI périmé / capture partielle : l'argent est capturé mais la réservation est restituée à 24 h ; l'alerte
  admin existante ne mentionne pas la fidélité.
- Latence webhook bornée (10 essais) mais peut dépasser le délai de réponse Stripe sous forte contention
  (rejeux idempotents).
- Version MariaDB d'o2switch inconnue : la preuve est faite sur MariaDB 12.3.2 (Windows, jetable).
