# R98 — Fidélité, commandes et isolation multi-comptes

> Statut : correctifs d'identité **implémentés** (commit local). Atomicité de la consommation des
> points : **analysée et préparée, NON implémentée** (elle modifie la règle de débit → décision
> fondateur). Aucun montant, taux, plafond ou règle commerciale modifié.

## 1. Corrigé par R98
Le JWT (e-mail, rôle) est figé à la connexion. Toute autorité vient désormais de l'id stable
(`token.sub` / `session.user.id`) relu en base, statut vérifié, échec fermé (401 / 403 / 503, aucune
écriture) :
- `POST /api/orders` : compte relu avant le parsing du corps ; le portefeuille consulté pour le crédit
  fidélité et le contrôle anti-auto-parrainage utilisent l'e-mail **courant** en base. Compte suspendu
  ou supprimé : commande refusée.
- `GET /api/loyalty/wallet` : mode consommateur par e-mail courant ; mode `?email=` réservé au rôle
  **primaire en base** `admin` + `active` (vue plateforme) ou `restaurant` (périmètre par id).
- `GET /api/loyalty/history` : registre par e-mail courant.
- Routes restaurant (`brands*`, `menu/*`, `restaurants` POST, `logo-prefill*`, `prefill-site`,
  `establishments`), `onboarding/chat`, `dishes/*` (contournement admin = rôle en base **et** `active`),
  ~22 pages SSR (fournisseur, prestataire, logistique, dashboard, commandes, créateur, franchise…).
- `consumeEmailChange` : le `LoyaltyCustomer` **suit** l'e-mail dans la même transaction ; si un
  portefeuille existe déjà à la nouvelle adresse, le changement est refusé (`collision`), rien n'est
  déplacé. Ferme l'héritage des points de A par le futur titulaire de l'ancienne adresse
  (`AUTH_EMAIL_CHANGE_ENABLED` est OFF par défaut).

## 2. NON corrigé — atomicité de la consommation des points (P1, préexistant)
Flux actuel :
1. `POST /api/orders` lit `pointsBalance` (instantané), calcule le crédit, écrit `Order.pointsRedeemed`.
   **Aucune réservation**, l'id du `LoyaltyCustomer` n'est pas lié à la commande.
2. Webhook B2C `payment_intent.succeeded` (`app/api/webhooks/stripe/route.ts`) : retrouve le
   portefeuille par l'e-mail **courant** du consommateur, puis `decrement` **inconditionnel** + ligne
   `redeem` ; idempotence par `findFirst` puis `create` (non atomique, `sourceEventId` NULL).

Conséquences :
- **Double dépense** : deux commandes (concurrentes ou simplement avant le premier webhook) obtiennent
  chacune le crédit maximal sur le même solde ; les deux débits passent, le solde devient négatif
  (affiché `max(0, …)`). Perte réelle : le crédit réduit le montant encaissé.
- Deux livraisons concurrentes du même événement peuvent débiter deux fois (P2).
- Changement d'e-mail entre commande et webhook : le débit vise le portefeuille de la nouvelle adresse
  (atténué par §1 : le portefeuille suit désormais l'e-mail).

### Solution préparée (sans changement de schéma)
a. **Réservation à la commande** : dans `POST /api/orders`, après calcul du crédit,
   `loyaltyCustomer.updateMany({ where: { id, pointsBalance: { gte: n } }, data: { pointsBalance: { decrement: n } } })`
   + `LoyaltyTransaction { type: 'redeem_hold', customerId, orderId, sourceEventId: 'hold:<orderId>' }`
   dans une transaction ; `count = 0` → commande sans crédit (prix plein). Le webhook **confirme** la
   réservation (lien par `customerId`, jamais par e-mail) ; expiration/annulation de la commande →
   libération (`increment`) idempotente (`release:<orderId>`). Nécessite le cycle de vie des commandes
   abandonnées (cron existant de nettoyage des `awaiting_payment`).
b. **Minimum** si (a) est refusé : débit webhook en transaction interactive avec
   `SELECT … FOR UPDATE` ; si solde < n, l'écart va dans `recoveryOffsetPoints` (mécanisme D3 existant)
   + alerte MONEY REVIEW.
c. **Idempotence** du débit : `sourceEventId = 'redeem:<orderId>'` pour profiter de
   `@@unique([sourceEventId, type])` (P2002 = déjà débité).

Tests à écrire avant implémentation : deux commandes concurrentes sur un solde couvrant une seule ;
deux webhooks concurrents de la même commande ; abandon → libération unique ; changement d'e-mail entre
commande et webhook ; preuve MySQL du `updateMany … gte` (un seul gagnant).

**Décision fondateur requise** : (a) modifie le moment du débit (règle D6 « débit au paiement
confirmé ») ; (b) crée une dette de points. Aucune des deux n'est appliquée par R98.

## 3. Autres risques résiduels
- `/api/loyalty/register` (public) crée un portefeuille pour n'importe quelle adresse (+10 pts) ;
  `/api/auth/register` l'adopte par `upsert` : pré-réservation possible d'une adresse (P2).
- `orders/[id]/status` garde un pré-filtre `token.role` (ne peut que restreindre ; le contournement
  admin du scope ne vérifie pas `active`) ; `referral/preview` utilise `token.email` (affichage seul).
- `callerOperator()` transforme une erreur DB en 401 (au lieu de 503) ; pages SSR : panne DB traitée
  comme déconnexion (pas de fuite).
- Message 401 « Utilisateur introuvable » devenu « Non autorisé » sur certaines routes partenaires.
