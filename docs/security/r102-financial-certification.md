# R102 — Certification financière R99 + R101 (local, non déployé)

> Statut : implémenté en local sur `r102/financial-cert-20261130` (base R101 `e3fe5e1c`). **Aucune migration**
> (le schéma est identique à R101 ; la table `StripePaymentException` vient de la migration R99). Aucun montant,
> taux, plafond ni règle commerciale modifié ; `lib/refund.ts` et `resolveLoyaltyCredit` intacts.

## 1. Remise fidélité non couverte : trace DURABLE
Un paiement arrivé après la restitution des points à 24 h, alors que le client a dépensé ces points ailleurs,
ne pouvait laisser qu'une ligne de log (`MONEY REVIEW`). Désormais `consumeOrderPoints` (webhook B2C) écrit une
ligne `StripePaymentException` : `eventId = loyalty_uncovered:<orderId>`, `reason = loyalty_points_uncovered`,
`targetType = order`, `expectedCents = Order.loyaltyCreditCents`, `amountTotal` = montant encaissé, état `open`.
Idempotente (clé unique), alerte admin dédiée (« Remise fidélité non couverte — commande PAYÉE… ») et audit
`loyalty.discount_uncovered`. Chemin strict : ligne impossible à écrire ⇒ 500 ⇒ Stripe renvoie. Si une livraison
ultérieure consomme finalement les points, la ligne passe `applied` / `applied_on_retry`.

Résolution manuelle (admin, après décision) :
```sql
SELECT eventId, targetId AS orderId, paymentIntentId, amountTotal, expectedCents, attempts, firstSeenAt
FROM StripePaymentException WHERE reason = 'loyalty_points_uncovered' AND state IN ('open','retrying');
-- clôture : UPDATE StripePaymentException SET state='resolved', resolution='<absorbed|recovered|refunded>',
--           resolvedAt=NOW(3), resolvedBy='<Operator.id>' WHERE eventId='loyalty_uncovered:<orderId>';
```

## 2. Confirmation de paiement en compare-and-set
Une expiration (page `/orders` ou balayage) survenant entre la lecture de la commande par le webhook et son
écriture `paymentStatus='paid'` produisait une commande PAYÉE + EXPIRÉE (jamais révélée au restaurant, pas de
`reconcile_manual`, pas d'alerte ghost). Reproduit sur MariaDB réelle. L'écriture est maintenant
`updateMany where { id, status not 'expired' }` ; 0 ligne ⇒ 500 ⇒ le renvoi prend la branche ghost.
Une commande payée + `cancelled` reste couverte par la file admin existante (`listCancelledPaidOrders`).

## 3. Balayage dédié (cron) — rien n'est planifié par ce commit
`POST /api/loyalty/holds/sweep` (en-tête `Authorization: Bearer $CRON_SECRET`, comparaison à temps constant,
refus si le secret est vide). Idempotent et sûr en concurrence (chaque restitution est un CAS, prouvé avec
4 appels concurrents et 3 balayages parallèles), borné (25 × 200 lignes, budget 20 s vérifié avant chaque lot),
reprenable (curseur `(createdAt, id)`), sans effet sur une commande payée. Il renvoie aussi un rapport en lecture
seule (`lib/loyalty-reconcile-report.ts`) : commandes payées avec réservation encore active, remises non
couvertes ouvertes, commandes `reconcile_manual`, autres exceptions R99 ouvertes (identifiants et comptes uniquement).

Activation (décision humaine) : planifier l'appel (cPanel cron de l'environnement visé, **URL de cet
environnement**), vérifier une exécution, puis seulement `LOYALTY_HOLD_SWEEP_CRON=true` pour couper le balayage
global déclenché par la page `/orders`. Sans ce drapeau, le comportement R101 est inchangé.

## 4. Rollback
- R102 → R101 : aucun schéma ; déplanifier d'abord l'appel cron (la route n'existe pas en R101 : 404), retirer le
  drapeau. Les lignes `loyalty_uncovered:*` restent inertes (à conserver : preuves).
- R101 → R100 : SQL de `docs/security/r101-points-reservation.md` §5, inchangé ; invariant « aucun double débit par
  le webhook R100 » prouvé sur MariaDB jetable avec tous les états R101/R102 (`tests/r102-mariadb-webhook-e2e.test.ts`).

## 5. Preuves
`tests/r102-mariadb-webhook-e2e.test.ts` (webhook réel, événements signés, API Stripe simulée hors ligne, MariaDB
réelle) et `tests/r102-mariadb-cron-sweep.test.ts` — opt-in `R102_MARIADB_URL` sur base **jetable** uniquement.
Exécutées avec `innodb_snapshot_isolation` OFF (défaut MariaDB 11.4, version relevée sur o2switch le 29/10/2026)
et ON (défaut ≥ 11.6).
