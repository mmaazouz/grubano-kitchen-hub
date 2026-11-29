# Grubano R33 — confiance IP, quota et mémoire des inscriptions partenaires (2026-11-26)

## Périmètre

- Base : `4d6a0de3` (R32, contient R31 `18680052`). Branche `qa/r33-ip-trust-abuse`, worktree isolé `grubano-r33-ip-trust`.
- Fichiers modifiés : `app/api/partners/register/route.ts`, `lib/rate-limit.ts` (crochet conditionnel désactivé par défaut).
- Fichier créé : `lib/partner-register-rate-limit.ts`.
- Tests ajoutés : `tests/partners-register-r33-host.test.ts`, `tests/partners-register-r33-limiter.test.ts`.
- Tout est local : mocks Prisma/DNS/SMTP, adresses fictives (plages de documentation). Aucun déploiement, aucun appel réel, aucun e-mail, aucune base, aucun Stripe, aucun push.

## Preuve d'infrastructure disponible

Le rapport privé Mission 5 (V-5, 2026-10-29) indique ceci, constaté par l'opérateur : **le frontal o2switch (LiteSpeed) ne réécrit pas `X-Forwarded-For`**. `%{REMOTE_ADDR}` reste fiable côté `.htaccess`.
Conséquence : le dernier maillon XFF, qui sert de clé à tous les quotas IP, est fourni par le client. Le runbook `CLOSED-BETA-RUNBOOK.md` §4 parle pourtant d'une « résistance à la forge prouvée » : cette phrase est contredite par V-5.
**Il n'existe aucune preuve** d'un en-tête que le frontal *écrase* avec l'adresse réelle. La stratégie de confiance n'est donc **pas modifiée** ; un crochet conditionnel est fourni (voir plus bas).

## Anomalies confirmées

| # | Gravité | Anomalie | Preuve avant correctif |
|---|---|---|---|
| A1 | **P1** | Injection d'hôte dans le lien de vérification : `X-Forwarded-Host: business.grubano.com:@evil.example` passe le contrôle d'hôte (on ne compare que le texte avant le premier `:`), puis l'en-tête est recopié tel quel dans le lien. L'hôte réel du lien devient `evil.example` (syntaxe userinfo). Effet : un vrai e-mail Grubano, envoyé à n'importe quelle adresse, contient un lien et un jeton qui partent vers un domaine tiers. Exploitable si `PARTNER_APP_URL` n'est pas défini sur le serveur (non vérifié). | 8 tests R33 rouges sur le code d'origine ; `new URL(...)` donne l'hôte `evil.example` |
| A2 | P2 | Schéma du lien recopié depuis `X-Forwarded-Proto` sans contrôle (`javascript://…`). | test rouge |
| A3 | P2 | Compteur mémoire non borné : 20 000 clés dans la fenêtre donnent 20 000 entrées conservées. Une valeur de 8 Ko est stockée telle quelle. | rejeu de la fonction d'origine (extraite de git) |
| A4 | P2 | Coût CPU quadratique : au-delà de 2 000 entrées, chaque requête reparcourt toute la Map. Mesures : 5 000 requêtes = 1,0 s ; 10 000 = 4,6 s ; 20 000 = 23,8 s, avec la boucle d'événements bloquée pour tout le processus. | même rejeu |
| A5 | P2 | IPv6 : une adresse par compartiment, donc un seul abonné (/64) dispose de 2^64 quotas. | test |
| A6 | **P1 (résiduel, infra)** | V-5 : le dernier maillon XFF est falsifiable. Le quota de 5/h est contournable par quiconque change cette valeur. | rapport Mission 5 + test diagnostique |

## Correctifs effectués

1. **Hôte** : le contrôle accepte uniquement une autorité bien formée (nom d'hôte ou `[IPv6]`, port numérique ≤ 65535). Le lien est construit à partir de cette autorité analysée, jamais de l'en-tête brut. Le schéma est limité à `http`/`https`, avec `https` par défaut. `PARTNER_APP_URL` reste prioritaire. Pour l'hôte légitime, le lien est identique octet pour octet.
2. **Limiteur** : `lib/partner-register-rate-limit.ts`, même politique (5 par client et par heure, fenêtre glissante). Plafond de 10 000 clés, avec éviction de la clé la moins récemment active. Expiration en O(1) amorti : la Map est triée par dernier passage, donc les clés expirées forment un préfixe. Au plus 5 horodatages par clé.
3. **Normalisation des clés**, sans changer de source de confiance : IPv4 sans port, IPv6 mappée vers IPv4, IPv6 regroupée par /64, toute valeur non IP tronquée à 64 caractères.
4. **Crochet conditionnel** `RATE_LIMIT_TRUSTED_IP_HEADER` dans `lib/rate-limit.ts`, **désactivé par défaut**. Variable absente : comportement inchangé, ce que les tests vérifient. Variable définie : on utilise l'IP unique et valide de l'en-tête nommé, sinon on revient à la logique historique.

## Contrôles anti-bot facultatifs (avis)

- `formStartedAt` est fourni par le client : un robot envoie `0`. Le rendre obligatoire ne changerait rien et casserait les pages en cache. **Pas de changement.**
- Le piège `website` reste utile contre les robots naïfs. **Conservé.**
- Améliorations réellement utiles (proposées, non faites) : (a) un jeton de formulaire signé côté serveur (HMAC de l'horodatage de rendu), qui rendrait le délai minimal vérifiable ; (b) un plafond global de *créations* par heure, qui borne l'envoi d'e-mails même avec des IP forgées. C'est une décision produit, car le plafond rend aussi l'inscription légitime refusable en cas d'attaque.
- Déjà borné, sans changement : chaque adresse cible reçoit au plus un e-mail de vérification, puisqu'un compte existant donne une réponse générique sans envoi.

## Tests

- Avant : 31/31 partenaires (R31+R32) ; R33-hôte sur le code d'origine : **8 échecs / 12**.
- Après : 8 fichiers ciblés, **116/116** ; suite complète **524 fichiers, 8078 réussis**, 0 échec. Comprend R33-hôte 12/12, R33-limiteur, R31, R32, `bespoke-limiters-lasthop`, `auth-rate-limit` et `email-admin-partner-pending`.
- TypeScript : aucune erreur dans `app/`, `lib/` ni dans les nouveaux fichiers ; 39 erreurs préexistantes, identiques sur la base `4d6a0de3` (mêmes fichiers de test, non touchés).

## Risques résiduels

1. **V-5 reste ouvert**, c'est un sujet d'infrastructure. Procédure pour le fermer (lecture seule d'abord, puis décision fondateur) :
   - faire poser par le frontal un en-tête **écrasé** inconditionnellement avec `%{REMOTE_ADDR}`. Exemple à valider sur LiteSpeed : `RequestHeader set X-Grubano-Client-IP "%{REMOTE_ADDR}e"`, ou une variante via `RewriteRule … [E=…]` ;
   - prouver depuis l'extérieur qu'une valeur forgée de cet en-tête est remplacée. Il faut une sonde, qui n'existe pas encore ;
   - ensuite seulement, définir `RATE_LIMIT_TRUSTED_IP_HEADER=x-grubano-client-ip`. L'activer sans cette preuve n'est pas plus sûr qu'aujourd'hui.
2. Le compteur est propre à chaque processus : un redémarrage ou un autre worker Passenger repart à zéro (test « restart »). Un quota global demanderait un stockage partagé : coût ou schéma, donc hors périmètre.
3. Compartiment `unknown` partagé si aucun en-tête n'arrive (inchangé).
4. Autres routes qui recopient `X-Forwarded-Host` dans des URL : `affiliate|creator|franchise|logistics|prestataire|supplier/connect`, `marketplace/.../pay`, `prestataire-*`. Ce sont des URL de retour Stripe, hors périmètre (pas de changement Stripe). À auditer séparément. `auth/magic-link` est déjà sûr (liste blanche, nom d'hôte seul) ; `account/email-change` utilise `NEXTAUTH_URL` en priorité.
5. Le runbook bêta §4 surestime la résistance à la forge. À corriger dans la documentation ops.

## Verdict

**READY** pour revue et fusion vers `develop`, pour le périmètre code (A1–A5 corrigés et testés). **NO-GO** pour annoncer le quota IP comme robuste en production tant que V-5 n'est pas fermé côté infrastructure.
