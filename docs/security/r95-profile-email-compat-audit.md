# R95 — Audit de compatibilité des profils liés par e-mail (LECTURE SEULE)

> Statut : **préparé, NON exécuté**. Aucune migration, aucune écriture. À exécuter uniquement par un humain,
> sur une **copie** de la base (ou en lecture seule sur staging), après décision fondateur.

## Pourquoi
R95 résout désormais le compte par **id stable** (JWT `sub` = `Operator.id`) puis relit l'e-mail **courant** en base.
Les profils partenaires (`Creator`, `LogisticsProfile`, `SupplierProfile`, `PrestataireProfile`) restent reliés à
l'Operator par **e-mail unique, sans clé étrangère**. R95 n'ajoute **aucune** exigence de rôle (pour ne verrouiller
personne) ; avant de rendre le rôle obligatoire, il faut mesurer :

1. les profils dont l'e-mail ne correspond à **aucun** Operator (orphelins → inaccessibles depuis R95 comme avant) ;
2. les profils dont l'Operator n'a **pas** le rôle correspondant (ni primaire, ni `OperatorRole`) ;
3. les correspondances qui ne tiennent qu'à la **casse** (l'appli compare en minuscules) ;
4. les Operators non `active`/`pending_review` encore liés à un profil actif.

## Requêtes (SELECT uniquement — MySQL)
```sql
-- 1. Profils orphelins (aucun Operator avec cet e-mail, insensible à la casse)
SELECT 'creator' AS kind, c.id, c.email FROM Creator c
  LEFT JOIN Operator o ON LOWER(o.email) = LOWER(c.email) WHERE o.id IS NULL
UNION ALL SELECT 'logistics', l.id, l.email FROM LogisticsProfile l
  LEFT JOIN Operator o ON LOWER(o.email) = LOWER(l.email) WHERE o.id IS NULL
UNION ALL SELECT 'supplier', s.id, s.email FROM SupplierProfile s
  LEFT JOIN Operator o ON LOWER(o.email) = LOWER(s.email) WHERE o.id IS NULL
UNION ALL SELECT 'prestataire', p.id, p.email FROM PrestataireProfile p
  LEFT JOIN Operator o ON LOWER(o.email) = LOWER(p.email) WHERE o.id IS NULL;

-- 2. Rôle non synchronisé (exemple creator ; répéter avec 'logistics', 'supplier', 'prestataire')
SELECT c.id AS profileId, o.id AS operatorId, o.role AS primaryRole
FROM Creator c JOIN Operator o ON LOWER(o.email) = LOWER(c.email)
WHERE o.role <> 'creator'
  AND NOT EXISTS (SELECT 1 FROM OperatorRole r WHERE r.operatorId = o.id AND r.role = 'creator');

-- 3. Correspondance seulement par la casse
SELECT 'creator' AS kind, c.id FROM Creator c JOIN Operator o
  ON LOWER(o.email) = LOWER(c.email) AND BINARY o.email <> BINARY c.email;

-- 4. Operator suspendu / autre statut encore lié
SELECT 'creator' AS kind, c.id, o.id, o.status FROM Creator c JOIN Operator o ON LOWER(o.email) = LOWER(c.email)
WHERE o.status NOT IN ('active', 'pending_review');
```
Noms de tables : vérifier le `@@map` éventuel dans `prisma/schema.prisma` avant exécution.

## Sortie attendue
Comptes uniquement (pas d'e-mails dans le rapport). Toute action corrective (sync de rôle, rattachement) =
décision fondateur + migration dédiée, **hors R95**.
