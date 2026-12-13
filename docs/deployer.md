# Déployer Ignitux — la procédure

26 septembre 2026. Le *où* est dans [`hebergement.md`](hebergement.md). Ce
document est le *comment* : la suite d'étapes, dans l'ordre, chacune
vérifiable avant la suivante.

> **Ce document remplace la section « Étapes de déploiement » de
> [`mise-en-production.md`](mise-en-production.md)**, écrite le 20 septembre.
> Ses trois premières étapes sont faites depuis : `trust proxy` est lu depuis
> l'environnement, Swagger ne se monte que sur `ENABLE_API_DOCS=true`, le
> filtre d'exception global existe, les deux `Dockerfile` existent et se
> construisent en CI, et `ignitux_prod` est migrée. Le reste de ce
> document-là — l'audit — garde sa valeur.

---

## Avant de commencer : ce qui est déjà prêt

Tu n'as rien à préparer côté code. **[mesuré]** aujourd'hui :

| | État |
|---|---|
| Image du serveur | existe, se construit en CI, **démarre pour de vrai** (test de fumée) |
| Image de l'interface | existe, se construit en CI |
| Port dynamique | les deux lisent `PORT` — corrigé le 26/09 côté interface, voir plus bas |
| Arrêt propre | `enableShutdownHooks()` : la connexion Postgres est libérée sur `SIGTERM` |
| Sonde de santé | `GET /health` interroge vraiment la base (`SELECT 1`) |
| Aucun état en mémoire | JWT sans session serveur, rien écrit sur disque — réplicable tel quel |
| Base de production | `ignitux_prod` migrée, 50/50 tables |

### Le piège que j'ai trouvé en écrivant ce document

L'interface écoutait **le port 3001 en dur**, alors que le serveur lisait déjà
`PORT`. Toutes les plateformes de conteneurs injectent `PORT` et routent le
trafic dessus : l'interface n'aurait rien reçu, le contrôle de santé aurait
échoué, la plateforme aurait redémarré en boucle — et le journal n'aurait
montré qu'un démarrage réussi. C'est la panne la plus déroutante d'un premier
déploiement.

Corrigé, et éprouvé : `PORT=3005` est bien respecté, et sans `PORT` le repli
reste 3001. **[mesuré]**

---

## Étape 1 — Domaine et adresses actuelles *(fait)*

Le site public répond sur `https://ignitux.com` (Vercel). L'API répond sur
`https://ignitux-backend.onrender.com` (Render). La route `/health` de l'API
et le contrôle CORS depuis `https://ignitux.com` ont été vérifiés.

Les anciens exemples `app.ignitux.fr` et `api.ignitux.fr` ne correspondent
pas à la configuration actuellement publiée : ne les recopier ni dans
`FRONTEND_URL`, ni dans `NEXT_PUBLIC_API_URL`.

---

## Étape 2 — Services actuels *(déjà créés)*

Les deux services sont reliés au dépôt Git :

| Application | Plateforme | Dossier | Adresse publique |
|---|---|---|---|
| `ignitux-api` | Render | `backend/` | `https://ignitux-backend.onrender.com` |
| `ignitux-app` | Vercel | `frontend/` | `https://ignitux.com` |

Vercel construit Next.js depuis `frontend/`; il n'utilise pas
`frontend/Dockerfile`. La variable de build obligatoire est :

```
NEXT_PUBLIC_API_URL=https://ignitux-backend.onrender.com
```

Ce n'est pas une variable d'environnement ordinaire : elle est **gravée dans
le paquet au moment du build**. Changer d'adresse d'API veut dire
reconstruire. Si tu l'oublies, l'interface se déploiera sans erreur et
appellera `127.0.0.1` — c'est-à-dire le navigateur de chaque visiteur.

---

## Étape 3 — Les variables d'environnement du serveur *(20 minutes)*

À poser sur `ignitux-api`. **Le serveur refuse de démarrer si l'une des
obligatoires manque** — c'est voulu : une panne bruyante au lancement coûte
cinq minutes, une panne silencieuse coûte un incident.

### Obligatoires

| Variable | Valeur | Ce qu'elle protège |
|---|---|---|
| `NODE_ENV` | `production` | active le préflight |
| `DATABASE_URL` | la chaîne du **pooler de session** vers `ignitux_prod` | jamais la base de développement |
| `JWT_SECRET` | 32 caractères aléatoires, **générés pour l'occasion** | une valeur d'exemple laissée ici est une faille : n'importe qui forge un jeton |
| `JWT_EXPIRES_IN` | `1d` | |
| `FRONTEND_URL` | `https://ignitux.com` | c'est l'origine autorisée par CORS. **En `http`, le préflight refuse de démarrer** |
| `TRUST_PROXY` | `1` | sans lui, le limiteur voit l'adresse du proxy et met tout le monde dans le même seau : une personne peut verrouiller tous les comptes |
| `MAIL_TRANSPORT` | `smtp` ou `log` | **doit être écrit** : par omission, un mot de passe oublié échoue en silence |

### Identité légale — obligatoires aussi

Un service ouvert au public doit publier qui l'édite, et une facture sans
raison sociale n'est pas une facture incomplète : c'est un document sans
valeur.

`IGNITUX_RAISON_SOCIALE`, `IGNITUX_ADRESSE`, `IGNITUX_EMAIL` — les trois sont
déjà renseignées dans `backend/.env.production`, à recopier.

`IGNITUX_IDENTIFIANT` (SIREN) et `IGNITUX_TVA` restent vides tant que
l'immatriculation n'existe pas : c'est prévu.

### Si `MAIL_TRANSPORT=smtp`

`MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`.
Les quatre premières sont déjà dans `.env.production` ; seul le mot de passe
manque. **Le préflight refuse un `MAIL_FROM` dont le domaine ne peut pas
exister** — `.test`, `.invalid`, `exemple.` : il attrape la valeur du fichier
modèle laissée en place.

### À laisser telles quelles

| Variable | Valeur | Pourquoi |
|---|---|---|
| `ENABLE_API_DOCS` | absente ou `false` | sinon la carte complète de l'API est publique |
| `IGINI_AI_ENABLED` | `true` | les générateurs |
| `ANTHROPIC_API_KEY` | ta clé | |

---

## Étape 4 — Les variables de l'interface *(5 minutes)*

Une seule compte, et c'est **l'argument de build** de l'étape 2 :
`NEXT_PUBLIC_API_URL=https://ignitux-backend.onrender.com`.

L'interface ne lit aucun secret. C'est normal : tout ce qu'elle reçoit part
dans le navigateur de chaque visiteur.

---

## Étape 5 — Le contrôle avant de déployer *(2 minutes)*

**Avant** de lancer le déploiement, sur ta machine :

```
node backend/scripts/verifier-production.mjs backend/.env.production
```

Il doit rendre **0 bloquant**. Il vérifie ce que le serveur vérifiera de
toute façon au démarrage — mais il le dit ici, où corriger coûte une minute,
plutôt que là-bas, où il faut relire des journaux.

Il doit rendre **0 bloquant**. Le site et l'API étant déjà publiés, tout
changement de configuration doit garder `FRONTEND_URL=https://ignitux.com`
et l'interface doit conserver l'URL de l'API Render ci-dessus.

---

## Étape 6 — Publier une version *(30 minutes)*

Le site et l'API sont déjà reliés au dépôt. Une fusion sur `main` déclenche
leurs déploiements automatiques. Pour une première installation, ou si les
services sont recréés, déployer **le serveur d'abord**, puis l'interface :
Next.js grave l'adresse de l'API à la construction.

1. Après une fusion autorisée sur `main`, attendre la fin du déploiement de
   `ignitux-api` sur Render et vérifier son état sain.
2. Vérifier depuis l'extérieur :
   ```
   curl https://ignitux-backend.onrender.com/health   → 200
   curl https://ignitux-backend.onrender.com/ready    → l'état détaillé, service par service
   curl https://ignitux-backend.onrender.com/docs     → 404
   ```
   Le troisième compte autant que les deux premiers : un 200 sur `/docs`
   voudrait dire que `ENABLE_API_DOCS` traîne.
3. Attendre la fin du déploiement Vercel de `ignitux-app`.
4. Ouvrir `https://ignitux.com` et **créer un compte**. Si l'inscription
   passe, CORS, la base et le serveur se parlent tous les trois.

---

## Étape 7 — Ce qu'il faut brancher le jour même *(2 heures)*

Pas « bientôt » : **le jour même**.

1. **Un collecteur d'erreurs.** Les `Logger.error` existent, chacun avec sa
   référence. Sans collecteur, personne ne les lit, et le premier bogue se
   découvrira par un message d'utilisateur. Le plus simple, et gratuit :
   **un salon Discord** (voir ci-dessous).
2. **Une sonde externe sur `/health`**, qui t'écrit quand ça ne répond plus.
3. **La sauvegarde planifiée** : `backend/scripts/sauvegarde.mjs` en tâche
   quotidienne, puis `verifier-sauvegarde.mjs` sur le résultat. Une sauvegarde
   qu'on doit penser à faire n'existe pas le jour où on en a besoin.

### Recevoir les erreurs dans Discord *(10 minutes, gratuit)*

Le serveur reconnaît une adresse de webhook Discord
(`https://discord.com/api/webhooks/…`) et y envoie un message court :
« Erreur Ignitux — réf … — MÉTHODE /chemin — moment », le message expurgé et
le début de la pile. Rien d'autre : ni corps de requête, ni en-têtes, ni
chaîne de requête, ni identifiant d'utilisateur. La référence est celle que
la personne voit à l'écran ; elle retrouve la ligne complète dans les
journaux Render.

1. Dans Discord, créer un serveur (le « + » de la colonne de gauche →
   « Créer le mien ») et un salon textuel, par exemple `#erreurs-prod`.
   Un serveur à toi seul suffit.
2. Sur le salon : **Paramètres du salon** (la roue dentée) → **Intégrations**
   → **Webhooks** → **Nouveau webhook**. Lui donner un nom (« Ignitux »).
3. **Copier l'URL du webhook.** Elle contient un jeton : quiconque l'a peut
   écrire dans le salon. Ne la mets ni dans le dépôt ni dans un message.
4. Dans Render → `ignitux-api` → **Environment** : ajouter
   `ERREURS_WEBHOOK_URL` = l'URL copiée, puis enregistrer (Render redéploie).
5. Vérifier : `https://ignitux-backend.onrender.com/ready` doit indiquer le rapporteur
   comme actif. La première vraie erreur 5xx arrivera dans le salon.

Si l'URL fuite : Paramètres du salon → Intégrations → Webhooks → supprimer
ce webhook, en créer un autre, remplacer la variable dans Render.

Une adresse qui n'est pas un webhook Discord reçoit, elle, la charge JSON
générique (champs nommés dans `backend/src/observability/rapporteur-erreurs.ts`).

---

## Étape 8 — Vérifier que rien ne s'est perdu en route *(15 minutes)*

Les harnais tournent contre n'importe quelle adresse :

```
node scripts/traversee-ecrans.mjs --web https://ignitux.com --api https://ignitux-backend.onrender.com
node scripts/parcours-premier-utilisateur.mjs --web https://ignitux.com --api https://ignitux-backend.onrender.com
node scripts/hors-ligne.mjs --web https://ignitux.com --api https://ignitux-backend.onrender.com
```

Le troisième vaut le détour : en `https`, le service worker s'installe enfin
pour de vrai. **En réseau local il ne peut pas** — un service worker exige un
contexte sécurisé, et seul `localhost` échappe à la règle. Le démarrage hors
ligne ne fonctionnera donc *qu'une fois le domaine en place*, et cette
commande est ce qui le confirmera.

---

## Règle de publication

Une fusion sur `main` met à jour le site et l'API en production. Il faut une
demande explicite du fondateur, une CI entièrement verte, puis vérifier les
deux services et le parcours public après le déploiement.

---

## Si quelque chose ne va pas

| Symptôme | Cause la plus probable |
|---|---|
| Le serveur ne démarre pas, journal explicite | une variable obligatoire manque — le message la nomme |
| L'interface s'affiche, rien ne charge | `NEXT_PUBLIC_API_URL` oubliée au build, ou `FRONTEND_URL` qui ne correspond pas exactement au domaine de l'interface |
| Tout le monde est déconnecté en même temps | `JWT_SECRET` a changé entre deux déploiements |
| Une personne bloque les connexions de tous | `TRUST_PROXY` absent |
| La plateforme redémarre en boucle, journal sain | le port — normalement réglé depuis le 26/09, mais c'est là qu'il faut regarder |
| `/ready` dit « dégradé » | normal si `MAIL_TRANSPORT=log` : il le dit et l'explique |
