# Grubano R33-B — reprise après revue indépendante (2026-11-27)

## Périmètre

- Base : `26a4aaaa` (R33). Branche `qa/r33b-review-fixes`, worktree isolé `grubano-r33b`.
- Deux anomalies seulement, plus l'examen du cas « en-tête de confiance activé mais absent ou invalide ».
- Fichiers modifiés : `app/api/partners/register/route.ts`, `lib/rate-limit.ts`.
- Fichier créé : `lib/ip-literal.ts`.
- Tests : `tests/partners-register-r33b.test.ts`.
- Tout est local, avec des mocks. Aucun déploiement, push, fusion, e-mail, paiement ou changement serveur. L'option `RATE_LIMIT_TRUSTED_IP_HEADER` n'est activée nulle part.

## Anomalie 1 — rétrogradation HTTP du lien de vérification

Sur `26a4aaaa`, quand `PARTNER_APP_URL` est absent, `X-Forwarded-Proto: http` produisait `http://business.grubano.com/api/partners/verify-email?token=…`. Cet en-tête est fourni par le client (V-5) : le jeton pouvait donc partir en clair.

**Correctif :** le lien est en `https`, sauf si les **trois** conditions suivantes sont réunies :
1. l'hôte est un hôte de boucle locale : `localhost`, `*.localhost`, `127.0.0.0/8` ou `[::1]` ;
2. il est nommé **explicitement** dans `PARTNER_REGISTER_ALLOW_HOST` (le joker `*` ne compte pas) ;
3. la requête annonce `http`.

`business.grubano.com` est toujours en `https`, même s'il figure dans la liste. `PARTNER_APP_URL` reste prioritaire, ce qui permet d'imposer une URL de développement en `http`.

## Anomalie 2 — validation IPv6

Sur `26a4aaaa`, `/^(?=.*:)[0-9a-f:.]{2,45}$/i` acceptait `a:b`, `:::`, `198.18.71.2:443` et `::1.2.3`.

**Correctif :** `lib/ip-literal.ts`, une analyse syntaxique réelle. Elle accepte 8 groupes de 1 à 4 chiffres hexadécimaux, ou moins avec un seul `::` valant au moins un groupe. Une fin IPv4 pointée n'est admise qu'en dernière position et compte pour 2 groupes. Elle refuse les zones (`%eth0`), les crochets, les ports et les préfixes.

Le code est **pur** : aucun module Node intégré n'est importé, ni dans ce fichier ni dans `lib/rate-limit.ts`. Un test le vérifie, ce qui garde la compatibilité avec tous les environnements qui importent `lib/rate-limit.ts`.

Le résultat est identique à `node:net` `isIPv6`, vérifié sur un corpus de cas et sur 20 000 chaînes aléatoires. Les identifiants de zone sont exclus volontairement de la comparaison.

## Examen — option activée, en-tête absent ou invalide

**Comportement retenu : repli sur la résolution historique (fail-open), jamais un compartiment partagé.**

Pourquoi : si l'option est activée et que l'en-tête manque, c'est que la règle du frontal ne fonctionne pas. Regrouper tout le monde dans un seul compartiment transformerait cette erreur de configuration en 429 général sur la connexion, ce que le contrat du limiteur interdit.

**Ajout :** un `console.warn` **une seule fois par processus et par motif** (`bad-name` / `absent` / `invalid`), **sans la valeur** de l'en-tête, qui est contrôlée par l'attaquant. La configuration défaillante devient ainsi visible dans les journaux Passenger.

Quand l'option est désactivée (variable absente ou vide) : aucun avertissement et comportement identique. Une IP valide est mise en minuscules, pour qu'une même adresse corresponde toujours à un seul compartiment.

**Conséquence à connaître :** une valeur présente mais invalide (par exemple une liste `a, b`) prouve que le frontal ajoute au lieu d'écraser. L'avertissement `invalid` signale donc que l'option ne protège rien en l'état.

## Tests

- **Avant**, R33-B appliqué au code de `26a4aaaa` : **17 échecs sur 75**. Détail : 9 rétrogradations HTTP, 5 valeurs invalides acceptées (`a:b`, `:::`, IPv4:port, `::1.2.3`), 3 nouveaux comportements (minuscules, avertissements). Les tests positifs passaient déjà : aucune régression.
- **Après** : R31 (16), R32 (7), route (8), R33-hôte (12), R33-limiteur (36), R33-B (75), `bespoke-limiters-lasthop` (9), `auth-rate-limit` (19), `email-admin-partner-pending` (9) : **191/191**.
- Suite complète : **525 fichiers, 8153 réussis**, 0 échec. TypeScript : 39 erreurs, identiques à `26a4aaaa` et à `4d6a0de3` (fichiers de test non touchés) ; aucune dans `app/`, `lib/` ni dans les fichiers R33-B.

## Verdict de sécurité

Les deux anomalies sont corrigées et testées dans les deux sens (tests négatifs et positifs). L'examen de l'option est documenté et couvert par des tests. Risque résiduel inchangé par rapport à R33 : V-5, le quota IP reste contournable tant que le frontal n'écrase pas un en-tête dédié.
