# R99 — Webhooks Stripe B2B : trace durable des paiements encaissés non appliqués

> Statut : code + migration **préparés**, rien n'est appliqué ni activé. Les webhooks fournisseur et
> prestataire restent derrière leurs doubles flags (404 quand OFF). Migration **non exécutée** sur
> aucune base (pas de MySQL jetable disponible localement : preuve SQL **NON FAITE**).

## 1. Règle
Un webhook B2B ne répond un **200 définitif** à un paiement encaissé mais non appliqué **que si** une
ligne `StripePaymentException` existe pour l'id d'événement Stripe. Si l'écriture échoue (base
indisponible, table absente avant migration), la réponse est **500** quel que soit l'âge de
l'événement : Stripe renvoie (≈ 3 jours en LIVE, quelques essais en TEST).

| Cas | Réponse | Ligne `StripePaymentException` |
|---|---|---|
| Appliqué par CAS | 200 `applied` | lignes `retrying` de la session → `applied` / `applied_on_retry` |
| Rejeu même PaymentIntent | 200 `noop` | lignes `retrying` → `applied` / `already_applied` |
| Transitoire < 24 h | 500 | `retrying` (best-effort : la base est souvent la cause) |
| Transitoire > 24 h, ou incohérence permanente | 200 **si** ligne `open` écrite, sinon 500 | `open` |
| Redélivrance d'un même événement | idem | même ligne (`eventId` unique), `attempts`+1, `lastSeenAt` |
| Deux livraisons concurrentes | idem | une seule ligne (P2002 → mise à jour) |
| Ligne déjà `applied`/`resolved`/`dismissed` | 200 | jamais rouverte (log `[PAYMENT-EXCEPTION-ALREADY-CLOSED]`) |
| Ligne `open` + échec transitoire ultérieur | 500 | reste `open` (les états ne font que monter : `retrying` → `open`), `attempts`+1 |
| Ligne payée avec PaymentIntent enregistré NULL | 200 si durable | `already_paid_other_payment_intent` (jamais traité comme rejeu) |

Contrôles **avant toute écriture** (inchangés + durcis) : signature (secret propre à chaque endpoint),
canal, session exacte, PaymentIntent présent, statut du document, **devise = `eur` obligatoire**
(absente = refus), **montant = montant attendu exact** (absent = refus), idempotence par CAS sur les
champs scalaires de la ligne. Montant attendu :
- `SupplyOrder.chargedCents` (écrit avec l'id de session par le starter) ;
- `ServiceMission.depositPaidCents` (idem) ;
- **nouveau** `ServiceInvoice.stripeCheckoutAmountCents`, écrit par `startServiceInvoiceCheckout`
  (montant complet) et `startServiceBalanceCheckout` (solde) **avec** l'id de session. `NULL` ou ≤ 0
  → `amount_unknown`, non appliqué, ligne durable (jamais deviné). Ferme l'écart R96 « facture
  prestataire sans contrôle de montant ».

Aucun calcul de montant, commission ou frais n'est modifié. L'alerte money-review et
`AdminAuditLog` restent best-effort et ne changent jamais la réponse.

## 2. Migration (additive, **MariaDB uniquement** : `ADD COLUMN IF NOT EXISTS` est une erreur de syntaxe sur MySQL 8 ; o2switch = MariaDB, même précédent que `dprime-staging-migrate.js`) — à exécuter AVANT le code, jamais `--accept-data-loss`
Générée hors ligne par `prisma migrate diff` (5.22.0) depuis le schéma de `cf26a761`.

```sql
ALTER TABLE `ServiceInvoice` ADD COLUMN IF NOT EXISTS `stripeCheckoutAmountCents` INTEGER NULL;

CREATE TABLE IF NOT EXISTS `StripePaymentException` (
    `id` VARCHAR(191) NOT NULL,
    `eventId` VARCHAR(191) NOT NULL,
    `eventType` VARCHAR(191) NOT NULL,
    `channel` VARCHAR(191) NOT NULL,
    `sessionId` VARCHAR(191) NULL,
    `paymentIntentId` VARCHAR(191) NULL,
    `targetType` VARCHAR(191) NOT NULL,
    `targetId` VARCHAR(191) NULL,
    `reason` VARCHAR(191) NOT NULL,
    `amountTotal` INTEGER NULL,
    `expectedCents` INTEGER NULL,
    `currency` VARCHAR(191) NULL,
    `state` VARCHAR(191) NOT NULL DEFAULT 'open',
    `attempts` INTEGER NOT NULL DEFAULT 1,
    `firstSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastSeenAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `resolvedAt` DATETIME(3) NULL,
    `resolution` VARCHAR(191) NULL,
    `resolvedBy` VARCHAR(191) NULL,
    UNIQUE INDEX `StripePaymentException_eventId_key`(`eventId`),
    INDEX `StripePaymentException_state_firstSeenAt_idx`(`state`, `firstSeenAt`),
    INDEX `StripePaymentException_sessionId_idx`(`sessionId`),
    INDEX `StripePaymentException_paymentIntentId_idx`(`paymentIntentId`),
    INDEX `StripePaymentException_targetType_targetId_idx`(`targetType`, `targetId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```
Procédure (calque Phase 1 / D′, §7 CLAUDE.md) : sauvegarde vérifiée → opérateur JS additif →
régénération du client Prisma dans le nodevenv (`./node_modules/.bin/prisma generate`) → seulement
ensuite le code. **Ordre impératif** : déployé avant la migration, le client Prisma régénéré lit la
colonne `ServiceInvoice.stripeCheckoutAmountCents` absente → erreur « unknown column » sur **toute**
lecture complète de facture prestataire (`lib/service-invoice.ts` `issueServiceInvoice` sans `select`,
donc `/api/prestataire-invoices/[missionId]`, `/pdf`, routes pay/deposit/forfait) ; les webhooks
répondent 500 (jamais 200). Flags prestataire OFF ⇒ surface limitée, mais l'ordre reste obligatoire.

## 2 bis. Runbook opérateur (R105)
1. `staging-backup.js --label pre-r99` (relever `BACKUP FILE` et `SHA256`), puis `r99-staging-migrate.js` en dry-run (défaut), puis avec `R99_CONFIRM`. Schéma **avant** code.
2. `r99-regen-client.js` ensuite (refuse la production, code 11 ; ne touche `tmp/restart.txt` que dans un arbre `app.grubano.com`).
3. **Repli `npx`** : si `node_modules/prisma` est absent, `r99-regen-client.js` retombe sur `npx prisma@5.22.0 generate`, qui **télécharge** depuis le réseau (accès sortant requis ; jamais le Prisma v7 global du serveur). Préférer un `node_modules/prisma` local présent ; sinon, vérifier que le réseau sortant est ouvert avant de lancer.
4. Une vérification post-migration en échec (code 17) ou un DDL en échec (16) ne se corrige **jamais** par une restauration de la sauvegarde sur une application en ligne : relancer en dry-run pour inspecter ; la relance converge (seuls les objets manquants sont émis).
4 bis. **Résultat `PASS (APPLIED, WITH WARNINGS)` (exit 0)** : l'application était en ligne pendant l'apply. Le nombre de lignes de `ServiceInvoice` peut **croître** (WARN `n ServiceInvoice row(s) written during the apply`) ; seule une **diminution** est un échec (17). Une `StripePaymentException` neuve déjà non vide au moment de la vérification est aussi un WARN (un écrivain — le code R99 ? — est actif, ce qui contredit l'ordre schéma-avant-code : vérifier l'ordre de déploiement), à condition que la vérification de forme / d'index unique ait réussi. `DATABASE CHANGED: YES` reste affiché.
4 ter. **Délai de verrou `R99_LOCK_WAIT_TIMEOUT`** (entier 1..600 s, défaut 30 ; autre valeur ⇒ refus config, exit 10) : chaque DDL (apply **et** rollback) s'exécute sous `SET SESSION lock_wait_timeout = N` sur la **même** connexion **et** porte sa propre clause MariaDB `WAIT N` (`ALTER TABLE \`ServiceInvoice\` WAIT N ADD COLUMN …`, `RENAME TABLE \`StripePaymentException\` WAIT N TO …`, `ALTER TABLE … WAIT N DROP COLUMN …` ; `CREATE TABLE IF NOT EXISTS` n'attend aucun verrou exclusif sur une table existante et reste inchangé) — la session et la relecture avant chaque instruction restent une seconde couche (pool Prisma fixé à 1 connexion, valeur relue avant chaque instruction ; sinon refus). Une transaction longue qui détient un verrou de métadonnées sur `ServiceInvoice` fait échouer l'opérateur en **exit 16** après N s (« LOCK WAIT TIMEOUT … statement i/n … k statement(s) applied … safe to re-run once the blocking transaction ends »), sans rien appliquer à moitié ; trouver le bloqueur avec `SELECT * FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Sleep'` ou `SHOW FULL PROCESSLIST`, puis relancer (idempotent). Sans ce délai, le serveur attendrait `lock_wait_timeout` (86400 s par défaut) en faisant faire la queue à tous les lecteurs/écrivains de la table.
4 quater. **Après un kill de l'opérateur** (Ctrl-C, perte SSH) pendant qu'un ALTER attend un verrou : le serveur abandonne le thread en attente (observé en R106 : thread disparu en moins de 3 s, rien appliqué). **Attendre N s (la valeur de `R99_LOCK_WAIT_TIMEOUT`, 30 par défaut), puis un dry-run avant toute autre action** ; ne jamais relancer à l'aveugle ni restaurer la sauvegarde.
5. Preuve réalisée sur MariaDB 12.3 **et, en R106, sur MariaDB 11.4.13 native** (Windows, `lower_case_table_names=1`) : rejeu complet de l'opérateur (apply, no-op, rollback, ré-apply) et suite de concurrence réelle (processus enfants, écrivains réels, verrou de métadonnées, deux opérateurs simultanés). **Reste non testé : Linux avec `lower_case_table_names=0`** (étape humaine). Les contrôles de forme portent sur des invariants (famille de type, nullabilité, sémantique du défaut, unicité de `eventId`, colonnes des index), les différences de collation sont un avertissement.

### Sessions héritées (avant R99)
Une session de facture créée avant le déploiement n'a pas de `stripeCheckoutAmountCents` : payée après,
elle aboutit en `amount_unknown` (200 + ligne `open`, aucune écriture → réconciliation manuelle).
Avant d'activer les flags, vérifier qu'il n'en reste aucune et les faire expirer/recréer :
```sql
SELECT id, number, stripeCheckoutSessionId FROM ServiceInvoice
WHERE status = 'issued' AND stripeCheckoutSessionId IS NOT NULL AND stripeCheckoutAmountCents IS NULL;
```

### Rollback
1. Revenir au code `cf26a761` (R97) **d'abord**.
2. Puis, seulement si nécessaire (les objets additifs sont inertes pour l'ancien code) :
**Dernier recours, application ARRÊTÉE (offline)** — via `scripts/server/r99-staging-migrate.js --rollback` (jamais à la main) :
- attestation `R99_APP_STOPPED=yes` (app stopped / OFFLINE) + phrase `R99_ROLLBACK_CONFIRM` ; export `R99_ROLLBACK_EXPORT` (chemin absolu, hors racine de l'app et hors `public`) obligatoire si la table ou la colonne contient des données ;
- la table n'est **jamais supprimée** : elle est renommée atomiquement (les preuves de paiements non appliqués sont conservées) :
```sql
RENAME TABLE `StripePaymentException` TO `StripePaymentException_r99bak_<YYYYMMDDHHMMSS UTC>`;  -- 1) non destructif, après export + recomptage des lignes ; envoyé : RENAME TABLE `StripePaymentException` WAIT N TO `…_r99bak_<…>`
ALTER TABLE `ServiceInvoice` DROP COLUMN `stripeCheckoutAmountCents`;  -- 2) EN DERNIER, après recomptage (nombre + somme) immédiatement avant ; envoyé : ALTER TABLE `ServiceInvoice` WAIT N DROP COLUMN `stripeCheckoutAmountCents`
```
- **ordre du rollback** : (1) les lignes de `StripePaymentException` sont recomptées et comparées au nombre exporté (différence ⇒ exit 15, rien n'est fait) ; (2) `RENAME` (non destructif) ; (3) `stripeCheckoutAmountCents` est recompté (nombre + somme) face à l'export ; (4) `DROP COLUMN` en dernier. Un exit 15 peut donc survenir **après** le `RENAME` (étape 3) : message « table already renamed to <bak>, column NOT dropped, no data deleted » — l'exit 15 signifie « rien de destructif n'a été fait ». La relance converge : la table est absente et sa sauvegarde présente, il ne reste que la colonne à exporter (**nouveau** chemin `R99_ROLLBACK_EXPORT`, un export existant n'est jamais écrasé) puis à supprimer ;
- une ré-application ultérieure crée une table **neuve** (la table `_r99bak_` n'est jamais inspectée ni modifiée) ;
- la table `_r99bak_` ne doit être supprimée qu'à la main, après réconciliation, par décision humaine.
Recommandé : **ne pas** annuler (additif, inerte, contient des preuves).

## 3. Réconciliation (manuelle, admin)
```sql
SELECT eventId, channel, reason, sessionId, paymentIntentId, targetType, targetId,
       amountTotal, expectedCents, currency, state, attempts, firstSeenAt, lastSeenAt
FROM StripePaymentException WHERE state IN ('open','retrying') ORDER BY firstSeenAt;
```
Clôture : `state='resolved'|'dismissed'`, `resolution` (applied_manually | refunded | dismissed…),
`resolvedAt`, `resolvedBy` (Operator.id). Aucune interface admin livrée par R99 (décision humaine).

## 4. Limites (non résolues par R99)
- **Base totalement indisponible au-delà de la fenêtre de renvoi Stripe** : aucune écriture durable
  possible ; la seule mémoire est chez Stripe (événements conservés 30 jours, renvoyables depuis le
  tableau de bord) + logs `[PAYMENT-EXCEPTION-NOT-PERSISTED]`. Un échec soutenu (500) peut conduire
  Stripe à désactiver l'endpoint (qui porte aussi `account.updated`) : surveillance obligatoire.
- Preuve sur MySQL réel du CAS et de l'unicité `eventId` sous concurrence : **NON FAITE** (mocks).
- `checkout.session.async_payment_failed` : aucune écriture (rien n'a été encaissé) ; la commande
  reste `pending` comme avant.
- `event.account` non contrôlé (charges de destination sur le compte plateforme), statut de mission
  lu et non protégé par CAS : inchangés depuis R96.
- Webhook B2C `/api/webhooks/stripe` : hors périmètre R99.

## 5. Préconditions avant activation des flags B2B (en plus de R96)
1. Migration §2 appliquée (sauvegarde vérifiée) et client régénéré, **avant** le code.
2. Preuve SQL sur une base jetable : insertion concurrente d'un même `eventId` (une seule ligne),
   CAS `updateMany` (un seul gagnant).
3. Requête de réconciliation §3 intégrée à la routine admin.
4. Préconditions R96 : `ALERT_EMAIL`, `ADMIN_AUDIT_ENABLED=true`, abonnement à
   `checkout.session.async_payment_succeeded`.
