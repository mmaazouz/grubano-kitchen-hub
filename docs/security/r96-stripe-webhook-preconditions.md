# R96 — Webhooks Stripe B2B : préconditions avant activation

> Statut : documentation. Rien n'est activé par R96. Les webhooks fournisseur et prestataire restent
> derrière leurs doubles flags (404 quand OFF).

## Politique de nouvel essai (`lib/webhook-payment-trace.ts`)
| Cas | Réponse | Trace |
|---|---|---|
| Session payée, appliquée par CAS | 200 `applied` | — |
| Rejeu, même PaymentIntent | 200 `noop` | — |
| Session `complete` mais `unpaid` (SEPA…) | 200, aucune écriture | — (attendre `async_payment_succeeded`) |
| Erreur transitoire (DB, session pas encore enregistrée), événement < 24 h | 500 → Stripe renvoie | ligne `[PAID-RETRY-PENDING]` + 1 alerte money-review par (événement, raison) |
| Même cas, événement > 24 h | 200 | `[PAID-NOT-APPLIED]` + alerte + AdminAuditLog |
| Incohérence permanente (autre session, montant, devise, statut, 2ᵉ PI…) | 200, aucune écriture | `[PAID-NOT-APPLIED]` + alerte + AdminAuditLog |

## Préconditions OBLIGATOIRES avant d'allumer `SUPPLIER_CONNECT` / `PRESTATAIRE_CONNECT` en réel
1. `ALERT_EMAIL` renseigné (alerte interne dédupliquée, jamais un e-mail client).
2. `ADMIN_AUDIT_ENABLED=true`, sinon une décision « encaissé, non appliqué » ne laisse aucune trace durable
   hors des logs Passenger.
3. Les endpoints Stripe des deux webhooks doivent être abonnés à `checkout.session.completed` **et**
   `checkout.session.async_payment_succeeded`. À vérifier dans le tableau de bord Stripe ; non vérifié par R96.
4. En mode TEST, Stripe ne renvoie que quelques fois : surveiller `[PAID-RETRY-PENDING]`.
5. Preuve du CAS sur MySQL réel (journal SQL Prisma sur staging) : non faite. Les tests unitaires simulent `count`.

## Écarts connus (acceptés, documentés)
- Facture prestataire : pas de contrôle de montant (la facture stocke le devis, pas le montant facturé). Le lien
  repose sur l'égalité exacte de l'id de session créé par le serveur.
- Statut de mission lu, pas protégé par CAS (pas de filtre relationnel dans l'`updateMany`).
- Montant ou devise absents dans l'événement : ignorés plutôt que rejetés (Stripe envoie toujours les deux).
- `event.account` non contrôlé : charges de destination reçues sur le compte plateforme. Le lien repose sur l'id de session.
- Une session A payée après qu'un nouvel essai (> 24 h, clé d'idempotence expirée) a enregistré une session B →
  `session_mismatch` tracé, non appliqué ; réconciliation manuelle.
- Les helpers `apply*Paid` sont dépréciés (aucun appelant hors tests).
