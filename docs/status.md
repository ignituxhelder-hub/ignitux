# État du projet

Dernière vérification complète des chiffres : 20/09/2026. Vérification partielle de production :
13/12/2026 — le site et l'API répondent; `/ready` confirme la base, les 90 modèles, SMTP, les
générateurs IA et le collecteur d'erreurs. Le contrôle visuel dans un navigateur réel et les
comptages détaillés ci-dessous restent à refaire.

## Comment vérifier ces chiffres soi-même

```bash
cd backend  && npx tsc --noEmit && npm run lint && npx vitest run
cd frontend && npx tsc --noEmit && npm run lint && npx vitest run && npm run build
```

Les tests de bout en bout ont besoin d'une vraie base et se lancent à part :

```bash
cd backend && npm run test:e2e
```

Au 20/09/2026 : **740 tests unitaires backend**, **251 tests de bout en bout**, **216 tests
frontend**, lint et type-check propres des deux côtés. **146 routes HTTP**, **46 tables**,
**15 pages**.

## Trois bases, séparées depuis le 19/09/2026

| Base | Usage |
|---|---|
| `postgres` | développement |
| `ignitux_prod` | production — isolée des bases de développement et de test |
| `ignitux_test` | tests de bout en bout, qui refusent de tourner ailleurs |

Même instance Supabase, donc données isolées mais pas infrastructure. Voir `docs/decisions.md`.

## Complet et testé

- **Comptes** — inscription/connexion JWT, bcrypt, rate-limiting, réinitialisation de mot de passe,
  vérification d'email, changement de mot de passe. `MailService` prend en charge SMTP; le contrôle
  de production du 13/12 confirme que le transport répond. En environnement local, le mode `log`
  reste le défaut si aucun transport n'est configuré.
- **Données personnelles (RGPD)** — export complet au format JSON, aperçu de suppression, et
  suppression de compte exigeant le mot de passe. L'export dit aussi ce qu'il ne contient pas. Un
  test lit `schema.prisma` et échoue si une table n'est pas classée : l'export ne peut pas se
  périmer en silence.
- **Projets** — CRUD, visibilité publique/privée, collaboration multi-comptes.
- **Constitution** — les 24 articles de la V1, dont **12 appliqués** par **16 règles exécutables**
  branchées sur de vrais points d'écriture. Journal des violations, audit qui mesure 9 articles à
  partir de comptages réels en base. Un test échoue si un article déclaré appliqué n'a pas de
  règle.
- **4 moteurs transverses** (mémoire, connaissance, workflow, score) — lecture ouverte aux
  collaborateurs, écriture réservée au porteur.
- **Automation (5ᵉ moteur)** — agit sans confirmation préalable, mais n'appelle jamais l'IA et
  journalise chaque exécution.
- **CRM** — entreprises, contacts, historique d'échanges. **Attention RGPD** : contient des
  données de tiers (voir `PROGRESS.md` §11.1).
- **Facturation** — devis, factures, avoirs, règlements, export CSV, numérotation sans trou,
  immuabilité après émission. **Ce n'est pas un logiciel certifié** : l'avertissement accompagne
  chaque réponse de l'API.
- **Financement** — apports, détenteurs de parts, historique daté de la répartition, dividendes
  réellement versés. Le modèle de participation est encodé (accord par projet, paliers validés par
  IGNITUX, droit de 5 % sur les dividendes une fois le capital transmis), et la majorité du porteur
  est protégée par le moteur constitutionnel.
- **Rachat progressif** — les trois conditions du modèle (rentabilité, autonomie, stabilité) sont
  définies **par le porteur lui-même**, qui déclare aussi quand elles sont atteintes. Ignitux ne
  fabrique aucun seuil et ne calcule aucun prix de rachat.
- **Compliance (France)** — 12 démarches, toutes sourcées individuellement. Pas un avis juridique.
- **Marketplace** — annuaire mentors/investisseurs, mise en relation par message. Aucune
  circulation d'argent.
- **Communauté** — projets publics, encouragements.
- **Interrupteur IA** — `IGINI_AI_ENABLED=false` bloque les 5 générateurs **en amont de tout appel
  réseau**. Un test vérifie que l'appel n'est jamais émis.

## Partiel

- **Offline First (article 16)** — le service worker garde les pages déjà visitées et leurs
  ressources statiques, puis affiche un écran Ignitux autonome pour une page jamais visitée. Le
  script navigateur `scripts/hors-ligne.mjs` vérifie le démarrage, le cache et le retour du réseau;
  quand l'API est disponible, il vérifie aussi l'absence de données personnelles dans les pages
  mises en cache. La file d'écriture et le cache de lecture daté restent séparés : ils gardent
  respectivement les écritures en attente et les réponses API consultées. Connexion, analyses et
  opérations qui demandent le serveur restent indisponibles hors ligne. Ce n'est pas encore une
  copie locale complète avec synchronisation et résolution de conflits.
- **Knowledge graph** — visualisation SVG réelle, mais alimentation manuelle ; l'auto-liaison par
  mot-clé reste une heuristique, pas une extraction sémantique.
- **Vérification d'email** — un compte non vérifié reste pleinement utilisable. Choix délibéré
  tant que la décision produit n'est pas prise.
- **Les 5 générateurs IGINI** — code complet, vérifiés en pipeline réel le 19/09/2026; actifs en
  production lors du contrôle `/ready` du 13/12/2026. Le budget réel d'utilisation reste à suivre.

## Bloqué (décision ou ressource externe nécessaire)

Chacun de ces points attend une réponse précise — la question exacte est dans `ESTIMATION.md`.

- **Fournisseur d'email** — SMTP fonctionne en production; documenter le fournisseur et son
  titulaire reste à faire.
- **Budget et modèle IA** — le plafond et le modèle par offre doivent être confirmés sur les mesures
  d'utilisation réelles de la production.
- **Les Gardiens (article 17)** — qui est Gardien, et que peut-il empêcher ? Sans réponse à la
  seconde question, le rôle n'a pas de traduction en code.
- **Montage juridique du 51/49** — contrat généré par Ignitux, ou modèle rédigé ailleurs ?
- **Compliance hors France** — la structure supporte déjà le champ `country` ; il manque des
  sources officielles pour la Suisse et le Portugal. Fabriquer du contenu réglementaire serait
  dangereux.
- **Marketplace avec transactions** — sortirait du cadre actuel (KYC, DSP2).

## Ce qui reste à vérifier visuellement

Le pipeline vérifie les parcours navigateur et l'ouverture hors ligne sur Chromium. Il reste à
faire une revue visuelle de la production dans un navigateur réel, puis une passe sur téléphone et
tablette : les tests automatisés ne remplacent pas ces vérifications d'affichage et d'usage.

## Hors scope, par choix assumé (pas un oubli)

- **Scores fabriqués** — un score renvoie `null` plutôt qu'un chiffre inventé sans donnée réelle.
- **Déploiement mobile natif** — non commencé; la PWA web est en ligne et installable.
