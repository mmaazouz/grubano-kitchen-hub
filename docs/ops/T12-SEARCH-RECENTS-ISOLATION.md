# T12 — Recherches récentes isolées par compte (`/eat/search`)

> Correctif LOCAL. Aucun déploiement, aucun push, aucun merge, aucune commande, aucun paiement, aucune action Stripe.
> Base : release staging `567d0414`. Branche locale : `hotfix/search-recents-account-isolation`.

## 1. Défaut confirmé (campagne de 30 tests humains, staging `567d0414`)

Sous QA-B, l'écran `/eat/search` (vue mobile, état « idle ») affichait les **recherches récentes de QA-A**
après un changement de compte dans le même profil Chrome.

**Cause** : `app/[locale]/eat/search/page.tsx` stockait l'historique sous une clé `localStorage` **globale**,
`grubano_search_recents`, sans identité ni dans la clé ni dans la valeur. Conséquences annexes, prouvées par
les tests contre le code d'origine :

- les recherches de B s'ajoutaient à la liste de A, et « Effacer » de B effaçait l'historique de A ;
- la liste était lue **une seule fois au montage** (`useEffect(..., [])`) : un changement de compte sans
  rechargement (déconnexion, diffusion de session d'un autre onglet) laissait la liste de A affichée sous B ;
- un visiteur non connecté voyait et alimentait le même historique ;
- `tests/recette-v1/web-storage-inventory.test.ts` classait ce point comme résiduel connu (`accepted-p3`).

## 2. Correctif

| Verrou | Mise en œuvre |
|---|---|
| Clé par compte | `grubano_search_recents.v2.u.<encodeURIComponent(session.user.id)>` — l'**id stable** (`token.sub` = `Operator.id`), jamais le nom ni l'e-mail |
| Propriétaire dans la valeur | enveloppe `{ v: 2, owner, terms }` ; une valeur dont `owner` ne correspond pas se lit **vide** |
| Identité inconnue = rien | `loading`, visiteur, session sans id / id vide / non-chaîne ⇒ aucune lecture, aucune écriture, rien affiché |
| Garde au rendu (1ʳᵉ frame) | `visibleRecents(state, ownerNow)` : la page n'affiche que des termes lus pour le propriétaire de la session **du rendu courant** |
| Écritures re-validées | `pushRecentFor` / `clearRecentsFor` refusent (null / false) si le propriétaire demandé n'est pas le propriétaire **déclaré** ⇒ une écriture tardive capturée sous A et exécutée sous B ne fait rien |
| Effet keyé sur l'identité | `[recentsOwnerNow]` : déclare (ou dé-déclare) puis relit, à chaque changement de compte |
| Deux onglets | écoute `storage` filtrée **par clé** : seul un changement du bucket du compte courant provoque une relecture |
| Cache avant/arrière (bfcache) | `pagehide` vide la liste (`flushSync`) avant le gel ; `pageshow` persisté ne la rétablit que si une session **fraîche du serveur** (`getSession()`) nomme le même compte ; réponse tardive après changement de compte ignorée (`recentsLive`) |
| Ancienne clé globale | jamais lue, **supprimée** à la visite de `/eat/search` (son contenu n'est attribuable à personne ; on ne le migre vers aucun compte) |
| Stockage corrompu | JSON invalide, tableau nu, enveloppe sans version, `terms` non-tableau, entrées non-chaînes / vides / doublons ⇒ lu vide ou nettoyé ; la recherche suivante réécrit une enveloppe propre |

Fonctions conservées : recherche mobile (typeahead) et desktop (barre du shell via `?q=`), historique limité
à 6 (plus récent d'abord, dédoublonnage insensible à la casse), « Effacer », navigation (retour, fiche
restaurant), favoris (inchangés, épinglés).

## 3. Fichiers modifiés

| Fichier | Nature |
|---|---|
| `lib/eat-search-recents.ts` | **nouveau** — magasin des recherches récentes par compte |
| `app/[locale]/eat/search/page.tsx` | câblage : suppression de l'ancien stockage global, owner de rendu, effet keyé, gate, bfcache |
| `tests/eat-search-recents-account-isolation.test.ts` | **nouveau** — scénarios + bords de la bibliothèque + épingles de source |
| `tests/helpers/search-recents-scenarios.ts` | **nouveau** — scénarios partagés (exécutés contre le correctif ET contre le code d'origine) |
| `tests/recette-v1/web-storage-inventory.test.ts` | reclassement : `accepted-p3` ⇒ `owner-scoped` + `legacy-purge` |
| `scripts/design-qa.config.mjs` | robot visual-QA : bucket v2 + session simulée avec `id` (sinon l'état idle n'a plus d'historique) |

## 4. Tests

### 4.1 Scénarios exigés (tous automatisés)

| # | Scénario |
|---|---|
| S1 / S1b | QA-A → QA-B (déconnexion, connexion, nouvelle visite) ; l'historique de A reste intact et non pollué |
| S2 | QA-B → QA-A ; « Effacer » de B n'efface pas A |
| S3 | A → B dans le **même** montage (diffusion de session) : aucune frame avec la liste de A |
| S4 / S4b / S4c | déconnexion : liste masquée dès la 1ʳᵉ frame ; visiteur : rien enregistré, rien affiché |
| S5 | identité inconnue (`loading`, id absent / vide / blanc / non-chaîne) |
| S6 / S6b | écritures tardives après changement d'identité / pendant `loading` |
| S7 / S7b / S7c | deux onglets : comptes différents, bascule de compte, même compte (« Effacer » propagé) |
| S8 / S8b–e | Retour (remontage routeur) ; bfcache : instantané vide, session fraîche B / déconnectée / erreur, même compte, réponse tardive |
| S9 | ancienne clé globale jamais attribuée |
| S10 | stockage corrompu |
| S11 / S12 | historique limité + dédoublonnage ; clé = id stable, jamais l'e-mail |

### 4.2 Preuve du défaut initial puis de la correction

| Exécution | Résultat |
|---|---|
| 22 scénarios contre le **code d'origine `567d0414`**, extrait **tel quel** de git (bloc `RECENTS_KEY` … `clearRecents`) et câblé comme la page d'origine | **20 ROUGES / 2 verts** : les 2 verts sont les scénarios « fonction conservée » (S8d, S11). S1 échoue exactement comme en recette humaine : `expected [ 'Pizza margherita', 'Sushi' ] to deeply equal []` |
| Épingles de source contre la page d'origine | **5 ROUGES** / 1 vert (l'épingle « favoris / résultats / navigation inchangés ») |
| Suite T12 après correctif | **35/35 verts** (22 scénarios + 7 bords de bibliothèque + 6 épingles) |
| 14 mutations du correctif (clé globale, lecture / écriture sans propriétaire déclaré, owner d'enveloppe ignoré, propriétaire « guest », adoption de l'ancienne clé, bfcache qui reprend sur toute session, événement `storage` non filtré, gate de rendu retiré, deps `[]`, pas de vidage au `pagehide`, « Effacer » qui ignore le refus, `alive` retiré dans la page et dans le simulateur) | **14/14 détectées** (rouges). La mutation « lecture sans propriétaire déclaré » a d'abord **survécu** : le cas n'ensemençait pas le bucket — test corrigé, puis rouge |
| Suite complète `vitest run` | **8540 réussis, 0 échec** (14 ignorés, 17 todo — inchangé), 2455 suites |
| `tsc --noEmit` | 48 erreurs = **exactement la base `567d0414`** (diff vide), aucune dans les fichiers touchés |
| ESLint (fichiers touchés) | 0 erreur, 0 avertissement |
| Build à froid `next build` | OK, **715/715** pages ; le chunk `/eat/search` émis contient le préfixe `grubano_search_recents.v2.` et les écouteurs `pagehide` / `pageshow` |

Limite de la preuve : le dépôt n'a **pas de DOM de test** (vitest `environment: 'node'`). Les scénarios exécutent
la vraie bibliothèque contre un `localStorage` en mémoire, chaque « onglet » ayant sa propre instance de
module ; le câblage React de la page est prouvé par épingles de source. **Aucun test navigateur réel avec deux
comptes n'a été fait** (pas de base ni de comptes en local) : c'est l'objet de la recette §6.

## 5. Réserves

1. **Le bucket de A reste dans le navigateur.** L'application ne le lit jamais pour B, mais une personne qui
   ouvre DevTools sous B peut le voir (même statut que favoris, adresses, géolocalisation). Option plus
   stricte, **non appliquée** car elle supprime l'historique de A sur un appareil partagé : purger les
   buckets des autres comptes quand un compte différent se déclare, ou à la déconnexion. Décision fondateur.
2. **Plus d'historique pour les visiteurs non connectés.** Changement de comportement voulu : un bucket
   « invité » serait partagé par tous les anonymes de l'appareil et réafficherait, après une déconnexion, ce
   qui a été tapé avant. Les recherches restent possibles, elles ne sont simplement pas mémorisées.
3. **L'ancienne clé n'est purgée qu'à la visite de `/eat/search`** (seul écran qui la lisait). D'ici là elle
   reste visible dans DevTools sur les profils déjà utilisés. Elle n’est jamais lue ni migrée. Son contenu est
   **perdu**, choix assumé car il n'est attribuable à aucun compte.
4. **Fenêtre résiduelle entre deux onglets.** Si l'onglet 2 change de compte, l'onglet 1 continue de croire A
   jusqu'à la diffusion de session de next-auth (événement inter-onglets / retour sur l'onglet). Une recherche
   tapée dans cette fenêtre s'enregistre dans le bucket de **A**. Elle n'est jamais montrée à B. Un contrôle
   serveur par écriture serait disproportionné pour un historique local.
5. **Le desktop n'enregistre pas d'historique** (requêtes venues de la barre du shell via `?q=`) et n'affiche
   pas la section, comme avant. Comportement préexistant, non modifié.
6. **Captures du robot visual-QA** : seed et session simulée mis à jour, mais le robot n'a pas été relancé.
7. Hors périmètre, non touché : les observations UX de la campagne, les autres clés résiduelles de
   l'inventaire R-K5 (`grubano_last_reservation`, panier `/eat-next` désactivé par drapeau).

## 6. Procédure de recette T12 sur staging (après autorisation distincte de déploiement)

**Préconditions** : build de cette branche déployé sur staging ; deux comptes consommateurs QA-A et QA-B ;
**un seul profil Chrome** ; vue mobile (< 900 px, ou DevTools « Toggle device toolbar ») pour voir
« Recherches récentes ». Utiliser des termes reconnaissables : `T12-A-sushi`, `T12-A-pizza`, `T12-B-burger`.

| # | Étapes | Attendu |
|---|---|---|
| R0 | Avant tout : DevTools › Application › Local Storage › `https://app.grubano.com`. Si `grubano_search_recents` existe (ancien build), noter sa présence. Ouvrir `/fr/eat/search`. | La clé `grubano_search_recents` **disparaît** ; aucun de ses termes n'apparaît à l'écran, quel que soit le compte. |
| R1 | Connexion QA-A ⇒ `/fr/eat/search` ⇒ chercher `T12-A-sushi` puis `T12-A-pizza` (Entrée) ⇒ revenir à l'état vide (effacer le champ). | « Recherches récentes » : `T12-A-pizza`, `T12-A-sushi`. Une clé `grubano_search_recents.v2.u.<idA>` existe. |
| R2 | Déconnexion (compte) ⇒ `/fr/eat/search` en visiteur ⇒ chercher `T12-visiteur`. | Aucune section « Recherches récentes ». Aucune clé nouvelle ne contient `T12-visiteur`. |
| R3 | Connexion QA-B ⇒ `/fr/eat/search`. | **Aucun** terme `T12-A-*` (critère T12). |
| R4 | Sous B : chercher `T12-B-burger` ⇒ état vide ⇒ « Effacer ». | Avant « Effacer » : seulement `T12-B-burger`. Après : section absente. |
| R5 | Déconnexion ⇒ connexion QA-A ⇒ `/fr/eat/search`. | `T12-A-pizza`, `T12-A-sushi` toujours présents (non effacés par B), aucun `T12-B-*`. |
| R6 | Retour navigateur : sous A sur `/eat/search` avec historique, se déconnecter, se connecter en B, puis bouton **Retour** plusieurs fois jusqu'aux pages `/eat/search` précédentes. | À aucun moment un terme `T12-A-*` n'est visible sous B. |
| R7 | Deux onglets : onglet 1 = A sur `/fr/eat/search` (historique visible). Onglet 2 : déconnexion puis connexion B. Revenir sur l'onglet 1. | L'onglet 1 ne montre plus l'historique de A (au plus tard au retour sur l'onglet) ; une recherche faite dans l'onglet 1 s'enregistre pour B, pas pour A. |
| R8 | Non-régression : historique limité à 6 (faire 7 recherches) ; doublons (`Sushi` puis `sushi`) ; recherche desktop (> 900 px, barre du haut) ; clic sur un résultat ⇒ fiche restaurant ; Retour ; favoris (cœur, filtre « Favoris » desktop). | 6 entrées max, plus récente en tête, sans doublon ; recherche, navigation et favoris inchangés. |

**Critère de clôture T12** : R3, R6 et R7 sans aucun terme de l'autre compte ; R5 prouve que l'historique de
A n'est ni lu ni détruit par B ; R0 prouve que l'ancienne clé n'est attribuée à personne.

**Note DevTools** : sous B, la clé `grubano_search_recents.v2.u.<idA>` de A **reste présente** dans le stockage
du navigateur (comme les favoris, adresses et géolocalisation — classe `owner-scoped` de l'inventaire R-K5) ;
l'application ne la lit jamais pour B. Voir réserve 1.
