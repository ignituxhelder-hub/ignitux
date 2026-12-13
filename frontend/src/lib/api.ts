import { CGU_VERSION } from './cgu';
import type { MonAcces, RoleEquipe } from './equipe';
import { envoieEspace } from './domaines';
import { cacheResponse, readCached, type IterableStorage } from './offline-cache';
import {
  adopterEcrituresSansAuteur,
  dismissRejected,
  enqueue,
  readState,
  replay,
  type OfflineState,
  type ReplayOutcome,
} from './offline-queue';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

// ── L'espace courant (Équipe, livraison 2 : l'argent) ──────────────────────
//
// `null` = « Mon espace ». Sinon, l'id du propriétaire dont on tient
// l'argent (comptable ou associé d'un de ses projets) : les seules routes
// des modules d'argent (facturation, comptabilité, banque, caisse — voir
// `domaines.ts`) partent avec `X-Espace`. Toute autre route ne le porte
// jamais : le serveur la refuserait (403), et elle concerne la personne
// connectée. Posé par `EspaceProvider`.

let espaceActif: string | null = null;

export function setEspaceActif(ownerId: string | null) {
  espaceActif = ownerId;
}

export function getEspaceActif(): string | null {
  return espaceActif;
}

/** Le message renvoyé par le serveur quand l'espace n'existe pas (ou plus) pour moi : 404. */
export const ESPACE_INTROUVABLE = 'Espace introuvable.';
export const MESSAGE_ESPACE_PERDU = 'Tu n’as plus accès à cet espace.';

type EspaceAVerifierHandler = (ownerId: string) => void;
let onEspaceAVerifier: EspaceAVerifierHandler | null = null;

/**
 * Prévenu quand une réponse met en doute l'espace courant. Le module d'API
 * ne change jamais d'espace tout seul : c'est `EspaceProvider` qui relit
 * `GET /espaces` et décide — rentrer chez soi seulement si l'espace a
 * réellement disparu de la liste.
 */
export function setEspaceAVerifierHandler(handler: EspaceAVerifierHandler | null) {
  onEspaceAVerifier = handler;
}

/** L'espace que CETTE requête porte, figé au moment de l'envoyer. */
function espacePour(path: string): string | null {
  return espaceActif && envoieEspace(path) ? espaceActif : null;
}

function enteteEspace(espace: string | null): Record<string, string> {
  return espace ? { 'X-Espace': espace } : {};
}

// ── L'utilisateur connecté (cloisonnement hors ligne) ──────────────────────
//
// Le cache et la file d'attente vivent dans le stockage du navigateur,
// partagé par tous ceux qui se connectent sur cet appareil. Posé par
// `AuthProvider` dès que la session est connue (et remis à null à la
// déconnexion).

let utilisateurActif: string | null = null;

export function setUtilisateurActif(userId: string | null) {
  utilisateurActif = userId;
  adopterEcrituresAnciennes();
}

/**
 * Les écritures hors ligne d'avant le cloisonnement (sans auteur) vont à la
 * première personne connectée (voir `adopterEcrituresSansAuteur`). Appelé
 * quand l'utilisateur OU le stockage est posé : l'ordre des deux au
 * démarrage n'est pas garanti.
 */
function adopterEcrituresAnciennes() {
  if (!utilisateurActif || !offlineStorage) return;
  if (adopterEcrituresSansAuteur(offlineStorage, utilisateurActif) > 0) onOfflineChange?.();
}

export function getUtilisateurActif(): string | null {
  return utilisateurActif;
}

/**
 * La clé du cache hors ligne : le chemin, préfixé par l'utilisateur
 * connecté, puis par l'espace quand la requête en portait un. Sans ce
 * cloisonnement, les factures lues chez Alice s'afficheraient hors ligne
 * chez soi — ou chez la personne qui se connecte ensuite sur le même
 * appareil.
 */
function cleHorsLigne(path: string, espace: string | null, utilisateur: string | null): string {
  const qui = `[u:${utilisateur ?? '-'}]`;
  return espace ? `${qui}[espace:${espace}]${path}` : `${qui}${path}`;
}

/**
 * Une réponse qui met en doute l'espace de CETTE requête : 404 « Espace
 * introuvable. » — l'accès a peut-être disparu (retiré du projet, rôle
 * changé). On ne change PAS d'espace ici : le 404 n'est cru qu'une fois
 * confirmé par la relecture de `GET /espaces` (voir `EspaceProvider`). Un
 * 403 ne fait jamais quitter l'espace : c'est un refus de l'action, pas de
 * l'accès. Rend le message à montrer, ou `null` si la réponse ne concerne
 * pas l'espace.
 */
function verifierEspace(status: number, message: string, espace: string | null): string | null {
  if (!espace) return null;
  if (status === 404 && message === ESPACE_INTROUVABLE) {
    onEspaceAVerifier?.(espace);
    return ESPACE_INTROUVABLE;
  }
  return null;
}

export class ApiError extends Error {
  /**
   * Le code machine du refus quand le serveur en donne un
   * (`credits_insuffisants`, `plafond_securite`…) : l'interface décide quoi
   * proposer sans relire la phrase.
   */
  public readonly code: string | null;
  /** Pour `credits_insuffisants` : le prix de l'action et le solde, en crédits. */
  public readonly requis: number | null;
  public readonly disponible: number | null;

  constructor(
    message: string,
    public readonly status: number,
    /**
     * Les messages un par un quand le serveur en renvoie une liste (erreurs
     * de validation) : `message` les réunit, `messages` permet de les lister.
     */
    public readonly messages: string[] = [message],
    corps: { code?: unknown; requis?: unknown; disponible?: unknown } | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = typeof corps?.code === 'string' ? corps.code : null;
    this.requis = typeof corps?.requis === 'number' ? corps.requis : null;
    this.disponible = typeof corps?.disponible === 'number' ? corps.disponible : null;
  }
}

/** Le code du refus « solde trop bas » (backend/src/credits/credits-insuffisants.ts). */
export const CODE_CREDITS_INSUFFISANTS = 'credits_insuffisants';
/** Le code du garde-fou de coût : des crédits de plus n'y changeraient rien. */
export const CODE_PLAFOND_SECURITE = 'plafond_securite';

/**
 * Le solde ne couvre pas l'action : le prix et le solde au moment du refus,
 * ou `null` pour toute autre erreur. C'est le seul refus où « voir mes
 * crédits » a un sens.
 */
export function creditsInsuffisants(erreur: unknown): { requis: number; disponible: number } | null {
  if (!(erreur instanceof ApiError) || erreur.code !== CODE_CREDITS_INSUFFISANTS) return null;
  return { requis: erreur.requis ?? 0, disponible: Math.max(0, erreur.disponible ?? 0) };
}

/** Le garde-fou de coût par compte (anti-abus), distinct d'un solde trop bas. */
export function estPlafondSecurite(erreur: unknown): boolean {
  return erreur instanceof ApiError && erreur.code === CODE_PLAFOND_SECURITE;
}

// Un token expiré ou invalide renvoie 401 sur n'importe quel endpoint protégé.
// Plutôt que de laisser chaque page afficher un message d'erreur générique et
// rester bloquée, on notifie un gestionnaire centralisé (branché par
// AuthProvider) qui déconnecte l'utilisateur et le renvoie vers /login.
type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  onUnauthorized = handler;
}

/**
 * Levée quand une lecture n'a pu être servie que depuis le cache local.
 * C'est volontairement une erreur distincte et non un succès silencieux :
 * l'appelant doit décider quoi afficher, et surtout signaler la date de la
 * donnée. Servir du cache comme si c'était frais serait présenter comme
 * réelle une information périmée.
 */
export class OfflineReadError extends Error {
  constructor(
    public readonly data: unknown,
    public readonly cachedAt: string,
  ) {
    super('Données hors ligne.');
    this.name = 'OfflineReadError';
  }
}

/**
 * Levée quand une écriture a été mise en file d'attente faute de réseau.
 * Ce n'est PAS un succès : rien ne garantit que le serveur l'acceptera.
 */
export class OfflineQueuedError extends Error {
  constructor(public readonly mutationId: string) {
    super("Pas de réseau : l'action est enregistrée et sera envoyée à la reconnexion.");
    this.name = 'OfflineQueuedError';
  }
}

/**
 * Une panne réseau (fetch qui rejette) n'est pas une réponse HTTP d'erreur.
 * La distinction est tout l'intérêt du mode hors ligne : un 422 doit être
 * montré à l'utilisateur, une coupure doit déclencher la mise en file.
 */
function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError;
}

/**
 * Options propres à Ignitux, distinctes de celles de `fetch`.
 *
 * `skipOfflineCache` existe pour une raison précise : toute réponse GET
 * réussie est recopiée dans le stockage local pour rester consultable hors
 * ligne. C'est utile pour une liste de projets ; c'est inacceptable pour
 * l'export de données personnelles, qui contient l'intégralité du CRM —
 * donc des coordonnées de tiers — et qui se retrouverait en clair dans le
 * navigateur, bien après que la personne a fermé l'onglet.
 */
interface RequestMeta {
  skipOfflineCache?: boolean;
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  meta: RequestMeta = {},
): Promise<T> {
  const espace = espacePour(path);
  // Figé à l'envoi, comme l'espace : la réponse se range chez CETTE personne.
  const utilisateur = utilisateurActif;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
        ...enteteEspace(espace),
      },
    });
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    return handleOffline<T>(path, options, espace, utilisateur);
  }

  const body = await res.json().catch(() => null);

  if (res.ok && (options.method ?? 'GET') === 'GET' && offlineStorage && !meta.skipOfflineCache) {
    cacheResponse(offlineStorage, cleHorsLigne(path, espace, utilisateur), body);
  }

  if (!res.ok) {
    // Ne déclenche la déconnexion que pour une requête qui portait un token
    // (401 = session expirée/invalide) — pas pour un 401 renvoyé par
    // /auth/login sur un mauvais mot de passe, où il n'y a pas de session à
    // perdre.
    const hadAuthHeader = Boolean((options.headers as Record<string, string> | undefined)?.Authorization);
    if (res.status === 401 && hadAuthHeader) {
      onUnauthorized?.();
    }

    const message =
      body && typeof body.message === 'string'
        ? body.message
        : Array.isArray(body?.message)
          ? body.message.join(' ')
          : 'Une erreur est survenue.';
    const messages =
      Array.isArray(body?.message) && body.message.every((m: unknown) => typeof m === 'string') && body.message.length > 0
        ? (body.message as string[])
        : [message];
    const messageEspace = verifierEspace(res.status, message, espace);
    if (messageEspace) throw new ApiError(messageEspace, res.status);
    throw new ApiError(message, res.status, messages, body && typeof body === 'object' ? body : null);
  }

  return body as T;
}

/**
 * Le CSV n'est jamais du JSON : on ne peut pas réutiliser `request`, qui
 * appelle systématiquement `res.json()`.
 */
async function requestCsv(path: string, token: string): Promise<string> {
  const espace = espacePour(path);
  const res = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...enteteEspace(espace) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const message =
      body && typeof body.message === 'string' ? body.message : 'Une erreur est survenue.';
    const messageEspace = verifierEspace(res.status, message, espace);
    if (messageEspace) throw new ApiError(messageEspace, res.status);
    throw new ApiError(message, res.status);
  }
  return res.text();
}

export type IdentityVerificationStatus = 'en_attente' | 'validee' | 'rejetee';

export interface IdentityVerification {
  id: string;
  document_type: string;
  status: IdentityVerificationStatus;
  rejection_reason: string | null;
  created_at: string;
}

/**
 * Un élément de la file de revue administrateur (GET
 * /identite/verifications/en-attente) — distinct d'`IdentityVerification`
 * parce que l'administrateur voit ce que le propriétaire n'a pas besoin de
 * revoir : champs extraits, signaux de fraude, identité du déposant. Les
 * octets des pièces n'y sont jamais : voir `getDocumentVerification`.
 */
export interface VerificationEnAttente {
  id: string;
  document_type: string;
  status: IdentityVerificationStatus;
  created_at: string;
  extracted_document_number: string | null;
  extracted_birth_date: string | null;
  extracted_expiry_date: string | null;
  /** false = chiffre de contrôle MRZ faux (signal) ; null = pas de MRZ lue. */
  mrz_checksum_valid: boolean | null;
  /** false = nom du compte absent de la pièce (signal) ; null = pas de nom de compte. */
  name_matches_account: boolean | null;
  a_un_verso: boolean;
  owner: { email: string; display_name: string | null };
}

export type FaceDocument = 'front' | 'back';

export interface Mandate {
  id: string;
  project_id: string;
  purpose: string;
  mandate_text: string;
  /** null tant que signerMandat n'a pas encore été appelé. */
  signed_full_name: string | null;
  /** null tant que signerMandat n'a pas encore été appelé. */
  signed_at: string | null;
  status: 'active' | 'revoquee';
}

/**
 * L'upload de pièce d'identité envoie du `multipart/form-data` : contrairement
 * à `request`, on ne fixe jamais `Content-Type` ici — le navigateur doit
 * poser lui-même la frontière multipart, que `fetch` calcule à partir du
 * `FormData` fourni.
 */
async function requestMultipart<T>(path: string, token: string, form: FormData): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, ...enteteEspace(espacePour(path)) },
    body: form,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      body && typeof body.message === 'string' ? body.message : 'Une erreur est survenue.';
    throw new ApiError(message, res.status);
  }
  return body as T;
}

/**
 * Le stockage utilisé pour le cache et la file d'attente. Injecté par
 * AuthProvider au montage plutôt que lu depuis `window` : ce module est
 * importé côté serveur par Next.js, où `localStorage` n'existe pas.
 */
let offlineStorage: IterableStorage | null = null;

export function setOfflineStorage(storage: IterableStorage | null) {
  offlineStorage = storage;
  adopterEcrituresAnciennes();
}

/**
 * Notifie l'interface qu'une écriture vient d'être mise en file, pour que
 * le bandeau hors ligne se mette à jour sans attendre un rechargement.
 */
type OfflineChangeHandler = () => void;
let onOfflineChange: OfflineChangeHandler | null = null;

export function setOfflineChangeHandler(handler: OfflineChangeHandler | null) {
  onOfflineChange = handler;
}

/**
 * Les routes qui ne doivent JAMAIS entrer dans la file d'attente.
 *
 * Trouvé en traversant les écrans avec un vrai navigateur : une tentative de
 * connexion hors ligne était mise en file comme n'importe quelle écriture, et
 * le corps de la requête est conservé tel quel. Le mot de passe en clair
 * atterrissait donc dans `localStorage`, et y restait :
 *
 *   {"path":"/auth/login","body":"{\"email\":\"…\",\"password\":\"…\"}"}
 *
 * C'est exactement ce que la file dit vouloir éviter — elle ne stocke pas le
 * jeton « pour qu'un vol du stockage local ne livre pas aussi la session » —
 * en pire : un jeton expire, un mot de passe non, et il ouvre souvent la
 * boîte mail avec.
 *
 * Deux autres raisons, qui tiendraient même sans le mot de passe :
 *
 * - **Une connexion en file ne peut pas être rejouée.** `replayOfflineQueue`
 *   exige un jeton, et un jeton ne s'obtient qu'en se connectant. L'entrée
 *   reste là pour toujours.
 * - **On promet quelque chose qui n'arrivera pas.** La personne lit « 1
 *   action en attente d'envoi » et croit sa connexion partie. Elle ne part
 *   jamais.
 *
 * Ces routes échouent donc tout de suite, en disant pourquoi.
 */
const JAMAIS_EN_FILE = [
  '/auth/login',
  '/auth/me/password',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
  '/users/signup',
  // Un message de chat hors ligne n'a pas de sens à rejouer plus tard : la
  // conversation aura avancé, et la réponse arriverait hors contexte. Même
  // raisonnement pour la lecture de l'historique : elle échoue tout de
  // suite plutôt que de servir un fil de discussion périmé sans le dire.
  '/chat/messages',
];

// Les routes d'exécution IA portent des ids au milieu du chemin : on les
// reconnaît par motif. Lancer une exécution coûte de l'argent (quota, coût
// IA) et ne doit pas être rejoué plus tard à l'insu de la personne ; valider
// ou refuser un résultat doit être un geste explicite et confirmé, pas une
// promesse « en attente » qui ressemble à une action faite.
const JAMAIS_EN_FILE_MOTIFS = [
  /^\/projects\/[^/]+\/tasks\/[^/]+\/(run|validate|refuse)$/,
  /^\/projects\/[^/]+\/compliance\/[^/]+\/(run|validate|refuse)$/,
  // La liste de mes espaces : c'est elle qui confirme un accès perdu, elle
  // ne doit jamais être servie depuis un cache périmé.
  // (`/espaces/entrepreneur` et `/espaces/investisseur` ne sont pas concernés.)
  /^\/espaces$/,
  // L'accès de mon équipe à mon argent : ni lu depuis un cache périmé, ni
  // activé ou coupé plus tard à mon insu — un tel choix se fait en ligne.
  /^\/espaces\/acces-argent(?:\/[^/?#]+)?$/,
];

/**
 * Écritures jamais mises en file, reconnues par motif (l'identifiant de projet
 * varie). Les statuts sont un document juridique : rejouer plus tard une
 * génération (appel Claude payant), une régénération, une retenue ou un
 * changement de forme juridique, à un moment où la personne ne regarde plus
 * l'écran, ferait plus de mal qu'un échec immédiat. Les lectures (GET)
 * restent servies par le cache comme les autres.
 */
const ECRITURES_JAMAIS_EN_FILE = [
  // Toutes les écritures de statuts, sous-routes comprises (retenir,
  // regenerer, deverrouiller…).
  /^\/projects\/[^/?#]+\/statuts(?:\/[^?#]*)?(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/forme-juridique(?:[?#].*)?$/,
  // Le dossier de création : cocher une pièce, marquer comme déposé ou
  // rouvrir sont des déclarations de la personne sur ce qu'elle a fait
  // elle-même. Les rejouer plus tard, à son insu, pourrait affirmer un dépôt
  // qu'elle a entre-temps annulé (ou l'inverse).
  /^\/projects\/[^/?#]+\/dossier-creation(?:\/(?:depose|rouvrir))?(?:[?#].*)?$/,
  // L'immatriculation : la fiche (SIREN, siège…) vient du Kbis de la personne,
  // et l'écriture de capital entre dans sa comptabilité. Rejouer plus tard une
  // fiche remplacée entre-temps, une suppression ou une écriture comptable,
  // à son insu, serait pire qu'un échec immédiat.
  /^\/projects\/[^/?#]+\/immatriculation(?:\/capital)?(?:[?#].*)?$/,
  // L'évaluation de financement : une demande lance une génération payante,
  // et une validation envoie le rapport à l'entrepreneur. Rejouées plus tard,
  // sans personne devant l'écran, elles feraient pire qu'un échec immédiat.
  /^\/projects\/[^/?#]+\/evaluations-financement(?:[?#].*)?$/,
  /^\/evaluations-financement\/revue\//,
  // Les actions IGINI se paient en crédits, à l'action : une analyse, une
  // forme juridique, un plan ou les questions du questionnaire rejoués plus
  // tard dépenseraient le solde de la personne (ou du propriétaire du projet)
  // sans personne devant l'écran pour voir le prix.
  /^\/projects\/[^/?#]+\/(?:analyze|legal-form|plan|financing-plan|development-plan|transmission-plan)(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/questionnaire\/questions-igini(?:[?#].*)?$/,
  // Un ajustement de crédits par un administrateur : un geste sur le solde
  // de quelqu'un d'autre, qui se fait en ligne ou pas du tout.
  /^\/admin\/credits\//,
  // Réseaux sociaux : la légende proposée par IGINI se paie en crédits, et une
  // publication part en public sur Instagram ou TikTok — ni l'une ni l'autre
  // ne doit partir plus tard sans personne devant l'écran. Connecter un compte
  // ouvre une page d'autorisation : hors ligne, cela n'a pas de sens.
  /^\/reseaux-sociaux\/suggestion(?:[?#].*)?$/,
  /^\/reseaux-sociaux\/publications\/[^/?#]+\/publier(?:[?#].*)?$/,
  /^\/reseaux-sociaux\/oauth\//,
];

/**
 * Ce qui ne doit jamais entrer en file — et, s'il y est quand même (mis par
 * un ancien écran, d'avant que la route ne soit interdite), ne doit jamais en
 * sortir vers le serveur : le rejeu refait ce tri (voir `replayOfflineQueue`).
 */
function jamaisEnFile(method: string, path: string): boolean {
  return (
    JAMAIS_EN_FILE.some((route) => path === route || path.startsWith(`${route}/`)) ||
    JAMAIS_EN_FILE_MOTIFS.some((motif) => motif.test(path)) ||
    (method !== 'GET' && ECRITURES_JAMAIS_EN_FILE.some((motif) => motif.test(path)))
  );
}

/**
 * Les routes qui font travailler IGINI — et se paient en crédits. Aucune ne
 * doit partir plus tard sans personne devant l'écran pour voir le prix.
 */
const ROUTES_IA_PAYANTES = [
  /^\/projects\/[^/?#]+\/(?:analyze|legal-form|plan|financing-plan|development-plan|transmission-plan)(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/questionnaire\/questions-igini(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/statuts(?:\/regenerer)?(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/(?:tasks|compliance)\/[^/?#]+\/run(?:[?#].*)?$/,
  /^\/projects\/[^/?#]+\/evaluations-financement(?:[?#].*)?$/,
  /^\/chat\/messages(?:[?#].*)?$/,
  /^\/reseaux-sociaux\/suggestion(?:[?#].*)?$/,
];

/**
 * Une écriture rejouée qui échoue est-elle retentée plus tard ? Oui pour une
 * panne (réseau, 5xx) sur une écriture ordinaire. **Jamais** pour une route
 * IGINI payante : retenter seul, en boucle, une action qui débite des crédits
 * est exactement ce que la file ne doit pas faire. (Le rejeu les écarte déjà
 * avant tout envoi ; ceci tient même si l'une d'elles y échappait.)
 */
export function rejeuRetentable(status: number, path: string): boolean {
  if (ROUTES_IA_PAYANTES.some((motif) => motif.test(path))) return false;
  return status === 0 || status >= 500;
}

const REJEU_INTERDIT =
  'Cette action ne se rejoue pas plus tard (elle fait travailler IGINI, qui se paie en crédits, ou engage ' +
  'ton projet) : rien n’a été envoyé. Refais-la en ligne si tu le souhaites.';

function handleOffline<T>(
  path: string,
  options: RequestInit,
  espace: string | null,
  utilisateur: string | null,
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();

  if (jamaisEnFile(method, path)) {
    throw new ApiError(
      'Pas de réseau. Ce type de demande ne peut pas être mis de côté pour plus ' +
        'tard — réessaie une fois la connexion revenue. Rien n’a été enregistré ' +
        'sur cet appareil.',
      0,
    );
  }

  if (!offlineStorage) {
    // Sans stockage, on ne peut ni servir du cache ni mettre en file. Dire
    // « hors ligne » sans rien avoir conservé serait trompeur.
    throw new ApiError('Pas de réseau, et aucun stockage local disponible.', 0);
  }

  if (method === 'GET') {
    const cached = readCached<T>(offlineStorage, cleHorsLigne(path, espace, utilisateur));
    if (!cached) {
      throw new ApiError("Pas de réseau, et cette donnée n'a jamais été chargée ici.", 0);
    }
    throw new OfflineReadError(cached.data, cached.cachedAt);
  }

  if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') {
    throw new ApiError('Pas de réseau.', 0);
  }

  const queued = enqueue(offlineStorage, {
    path,
    method,
    body: typeof options.body === 'string' ? options.body : null,
    label: describeMutation(method, path),
    // L'écriture repartira dans l'espace où elle a été faite, même si la
    // personne a changé d'espace entre-temps.
    ...(espace ? { espace } : {}),
    // Et elle ne repartira qu'avec la session de SON auteur.
    ...(utilisateur ? { utilisateur } : {}),
  });
  if (!queued) {
    // Le stockage a refusé de conserver l'écriture (quota plein, navigation
    // privée). Annoncer « en attente d'envoi » serait faux : rien n'attend,
    // et l'action aurait disparu au prochain chargement. Mieux vaut le dire
    // tout de suite, tant que la personne peut encore agir.
    throw new ApiError(
      "Pas de réseau, et le stockage de ton navigateur n'a pas pu conserver cette action : " +
        "elle n'est PAS enregistrée. Note-la et refais-la une fois reconnecté.",
      0,
    );
  }

  onOfflineChange?.();
  throw new OfflineQueuedError(queued.id);
}

/**
 * Libellé lisible d'une écriture en attente. Volontairement grossier :
 * mieux vaut « Écriture sur /projects/p1/tasks » qu'une phrase élégante
 * qui se désynchroniserait des routes réelles.
 */
function describeMutation(method: string, path: string): string {
  const verbs: Record<string, string> = {
    POST: 'Création',
    PATCH: 'Modification',
    DELETE: 'Suppression',
  };
  return `${verbs[method] ?? method} sur ${path}`;
}

/**
 * Une ressource a-t-elle déjà été écrite pendant CE rejeu ?
 *
 * Le cas à éviter : deux modifications hors ligne du même projet. La première
 * est rejouée et repousse la date de dernière modification à maintenant. La
 * seconde, capturée avant, se heurterait alors au garde du serveur — et la
 * personne verrait « ce projet a changé pendant que tu étais hors ligne »
 * alors que ce qui a changé est sa propre modification, partie dix
 * millisecondes plus tôt.
 *
 * On compare par préfixe et dans les deux sens : `/projects/x` et
 * `/projects/x/secteur` touchent la même ligne, et créer une tâche sous
 * `/projects/x/tasks` peut aussi la dater. Le test est volontairement large :
 * ce qu'il coûte quand il se trompe est de ne PAS détecter un conflit, c'est-
 * à-dire de revenir au comportement d'avant ce dispositif. L'erreur inverse —
 * refuser le travail de quelqu'un pour un conflit qui n'existe pas — coûte
 * beaucoup plus cher.
 */
function dejaEcriteDansCeRejeu(envoyees: string[], chemin: string): boolean {
  return envoyees.some((deja) => chemin.startsWith(deja) || deja.startsWith(chemin));
}

/**
 * Rejoue la file d'attente. Le jeton est passé par l'appelant : la file ne
 * stocke jamais d'identifiant d'authentification, pour qu'un vol du
 * stockage local ne livre pas aussi la session.
 *
 * ── L'âge de capture ─────────────────────────────────────────────────────
 *
 * Chaque écriture rejouée part avec `X-Ignitux-Capture-Age` : le nombre de
 * millisecondes écoulées depuis sa mise en file. Le serveur s'en sert pour
 * refuser une écriture qui effacerait une version plus récente (voir
 * `backend/src/hors-ligne/`).
 *
 * Un âge, et non une date, parce qu'une date viendrait de l'horloge de
 * l'appareil — qu'on ne contrôle pas. Une montre en retard de dix minutes
 * ferait refuser tout ce que la personne a fait hors ligne. Un âge est une
 * soustraction entre deux lectures de la même horloge ; son décalage
 * s'annule.
 */
export function replayOfflineQueue(token: string) {
  // Sans utilisateur connu, on ne sait pas à qui appartient le jeton : rien
  // ne part (une écriture n'est rejouée qu'avec la session de son auteur).
  const auteur = utilisateurActif;
  if (!offlineStorage || !auteur) {
    return Promise.resolve({ sent: 0, rejected: 0, remaining: 0 } as ReplayOutcome);
  }

  const envoyees: string[] = [];

  return replay(offlineStorage, async (mutation) => {
    // Une écriture qu'un ancien écran a mise en file avant que sa route ne
    // soit interdite (une analyse, une exécution de tâche…) : jamais envoyée.
    // Elle passe dans les refusées, où la personne lit pourquoi.
    if (jamaisEnFile(mutation.method, mutation.path)) {
      return { ok: false as const, retryable: false, status: 0, reason: REJEU_INTERDIT };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
    const age = Date.now() - Date.parse(mutation.queuedAt);
    if (Number.isFinite(age) && age >= 0 && !dejaEcriteDansCeRejeu(envoyees, mutation.path)) {
      headers['X-Ignitux-Capture-Age'] = String(age);
    }
    // L'espace où l'écriture a été faite, pas celui où l'on est maintenant.
    if (mutation.espace && envoieEspace(mutation.path)) headers['X-Espace'] = mutation.espace;

    try {
      const res = await fetch(`${API_URL}${mutation.path}`, {
        method: mutation.method,
        headers,
        body: mutation.body ?? undefined,
      });
      if (res.ok) {
        envoyees.push(mutation.path);
        return { ok: true as const };
      }

      const body: unknown = await res.json().catch(() => null);
      const reason =
        body && typeof (body as { message?: unknown }).message === 'string'
          ? ((body as { message: string }).message)
          : 'Refusée par le serveur.';

      // 5xx : le serveur a un problème, l'écriture reste valable et sera
      // retentée. 4xx : le serveur l'a jugée invalide, la retenter en
      // boucle ne ferait que bloquer tout ce qui suit dans la file.
      return { ok: false as const, retryable: rejeuRetentable(res.status, mutation.path), status: res.status, reason };
    } catch {
      return {
        ok: false as const,
        retryable: rejeuRetentable(0, mutation.path),
        status: 0,
        reason: 'Réseau indisponible.',
      };
    }
  },
  undefined,
  // Seulement les écritures de la personne connectée ; celles d'un autre
  // compte (ou d'auteur inconnu) restent en file, intactes.
  (mutation) => mutation.utilisateur === auteur,
  );
}

/** La file vue par la personne connectée : ses seules écritures. */
export function readOfflineState(): OfflineState {
  if (!offlineStorage) return { pending: [], rejected: [], nextId: 1 };
  const etat = readState(offlineStorage);
  const siennes = <M extends { utilisateur?: string }>(m: M) =>
    utilisateurActif !== null && m.utilisateur === utilisateurActif;
  return { ...etat, pending: etat.pending.filter(siennes), rejected: etat.rejected.filter(siennes) };
}

export function dismissRejectedMutation(id: string): OfflineState {
  if (!offlineStorage) return { pending: [], rejected: [], nextId: 1 };
  const next = dismissRejected(offlineStorage, id);
  onOfflineChange?.();
  return next;
}

export interface User {
  id: string;
  email: string;
}

export interface Project {
  id: string;
  owner_id: string;
  title: string;
  description: string | null;
  /** Le secteur du projet. null tant qu il n a pas ete demande. */
  sector: string | null;
  /** La forme juridique confirmee par la personne. null tant qu elle n a pas tranche. */
  confirmed_legal_form: string | null;
  is_public: boolean;
  /** Quand le propriétaire l'a archivé ; null tant qu'il est en cours. */
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface BylawAssociate {
  id: string;
  full_name: string;
  share_basis_points: number;
}

export interface CompanyBylaws {
  id: string;
  legal_form: string;
  capital_cents: number;
  head_office: string;
  duration_years: number;
  content: string;
  status: 'brouillon' | 'retenue';
  finalized_at: string | null;
  associates: BylawAssociate[];
}

export type EtatPieceDossier = 'pret' | 'a_faire' | 'non_concerne';

/** Réponse du dossier de création — en camelCase, telle que le serveur l'envoie. */
export interface DossierCreation {
  forme: string | null;
  pieces: { id: string; titre: string; etat: EtatPieceDossier; detail: string; cochable: boolean }[];
  etapes: { id: string; titre: string; texte: string; lien: string; lienLibelle: string }[];
  frais: { miseAJour: string; lignes: string[]; avertissement: string; sources: { libelle: string; url: string }[] };
  filing: {
    status: 'preparation' | 'depose';
    checkedItems: string[];
    depositedAt: string | null;
    filingReference: string | null;
  };
  /** Vrai quand une fiche d'immatriculation existe. Absent d'un serveur plus ancien. */
  immatriculee?: boolean;
  registration?: { siren: string; registeredOn: string } | null;
}

/** Fiche d'immatriculation — en camelCase, telle que le serveur l'envoie. */
export interface Registration {
  id: string;
  projectId: string;
  siren: string;
  siret: string | null;
  vatNumber: string | null;
  legalName: string;
  headOffice: string;
  /** `AAAA-MM-JJ`. */
  registeredOn: string;
  capitalEntryId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EtatImmatriculation {
  registration: Registration | null;
  /** Tiré des statuts retenus : à confirmer par la personne, jamais enregistré tel quel. */
  suggestion: { legalName: string; headOffice: string } | null;
}

export interface SaisieImmatriculation {
  siren: string;
  siret?: string | null;
  vatNumber?: string | null;
  legalName: string;
  headOffice: string;
  /** `AAAA-MM-JJ`. */
  registeredOn: string;
}

export interface LigneEcritureCapital {
  compte: string;
  libelleCompte: string;
  natureCompte: string;
  debitCents: number;
  creditCents: number;
}

export interface EtatCapitalImmatriculation {
  proposition: {
    montantCents: number;
    libelle: string;
    date: string;
    lignes: LigneEcritureCapital[];
  } | null;
  /** Vrai seulement si l'écriture existe dans le journal (une réservation pendante ne compte pas). */
  dejaEnregistree: boolean;
  /** L'écriture telle qu'elle est DANS le journal, quand elle est enregistrée — jamais recalculée. */
  enregistree?: {
    entryId: string;
    date: string;
    libelle: string;
    montantCents: number;
    lignes: LigneEcritureCapital[];
  } | null;
  /** Une autre demande est en train d'enregistrer l'écriture. */
  enregistrementEnCours?: boolean;
  /** Pourquoi il n'y a pas de proposition (null quand il y en a une). */
  raison: string | null;
}

/** Ce que la personne a vu et confirmé : le serveur refuse (409) si la proposition a changé. */
export interface ConfirmationCapital {
  montantCents: number;
  /** `AAAA-MM-JJ`. */
  date: string;
}

export interface GenerateBylawsInput {
  capitalCents: number;
  headOffice: string;
  durationYears: number;
  associates: { fullName: string; shareBasisPoints: number }[];
}

export interface Collaborator {
  id: string;
  project_id: string;
  user_id: string;
  created_at: string;
  /** Son rôle sur le projet (voir lib/equipe.ts). */
  role: RoleEquipe;
  user: { id: string; email: string };
}

export interface PublicProject {
  id: string;
  title: string;
  description: string | null;
  created_at: string;
  /**
   * Le nom du porteur, tel qu'il a choisi de l'afficher — jamais son adresse.
   *
   * `null` quand il n'en a pas renseigné. Ce n'est pas « Anonyme » : il n'a
   * pas choisi l'anonymat, il n'a pas rempli le champ. L'écran le dit avec ses
   * mots plutôt que d'inventer une intention (article 21).
   */
  porteur: string | null;
}

export interface CommunityComment {
  id: string;
  project_id: string;
  /** Sert à reconnaître ses propres commentaires, pas à les afficher. */
  author_id: string;
  /** Le nom de l'auteur, ou null s'il n'en a pas renseigné. */
  auteur: string | null;
  content: string;
  created_at: string;
}


/** Une des trois conditions de rachat du modèle économique. */
export interface BuybackCondition {
  kind: 'rentabilite' | 'autonomie' | 'stabilite';
  label: string;
  /** Ce que le porteur a écrit, ou null tant qu'il ne l'a pas fait. */
  definition: string | null;
  reachedAt: string | null;
}

export interface BuybackProgress {
  notice: string;
  conditions: BuybackCondition[];
  definedCount: number;
  reachedCount: number;
  totalCount: number;
  /** null tant que les trois conditions ne sont pas écrites. */
  allReached: boolean | null;
  missingDefinitions: string[];
}

/** Export des données personnelles (RGPD art. 15). La forme exacte vient du serveur. */
export interface UserDataExport {
  genere_le: string;
  a_propos_de_ce_fichier: string;
  avertissement: string;
  donnees: Record<string, unknown>;
  non_inclus: Array<{ donnees: string; pourquoi: string }>;
}

/** Ce que la suppression du compte détruira, consultable avant de la lancer. */
export interface DeletionPreview {
  compte_supprime_definitivement: boolean;
  resume: Record<string, number>;
  avertissements: string[];
  journal_constitutionnel: string;
}

/**
 * Disponibilité des 5 générateurs IGINI. Interrogée avant d'afficher les
 * boutons : une fonctionnalité éteinte doit se dire éteinte, pas échouer.
 */
export interface IginiStatus {
  generatorsEnabled: boolean;
  /** Texte à afficher quand c'est éteint. `null` quand tout fonctionne. */
  unavailableReason: string | null;
}

/**
 * L'enchaînement IGINI d'un projet (backend/src/projects/enchainement-model.ts) :
 * analyse, forme juridique, plans de construction, de financement et de
 * développement, lancés d'un seul clic et suivis par le serveur.
 */
export type EtapeEnchainement = 'analyser' | 'former' | 'construire' | 'financer' | 'developper';

export interface VueEnchainement {
  statut: 'pret' | 'en-cours' | 'termine' | 'arrete';
  etapes: Array<{
    id: EtapeEnchainement;
    libelle: string;
    credits: number;
    etat: 'a-faire' | 'en-cours' | 'fait';
  }>;
  /** Le prix des étapes qui restent à faire, en crédits. */
  creditsRestants: number;
  arret: { etape: EtapeEnchainement; message: string; voirCredits: boolean } | null;
}

export interface Analysis {
  id: string;
  project_id: string;
  summary: string;
  feasibility_score: number;
  /**
   * Pourquoi ce score, dans les mots du modele qui l a donne.
   *
   * null pour les analyses anterieures a ce champ. L ecran le dit au lieu
   * d en fabriquer une : inventer le raisonnement du modele serait pire
   * que de reconnaitre qu il manque.
   */
  score_rationale?: string | null;
  strengths: string[];
  risks: string[];
  next_steps: string[];
  /**
   * Les pages reellement consultees par la recherche web d IGINI — jamais
   * des URLs recitees de memoire. Absent pour les analyses anterieures a
   * cette fonctionnalite ; tableau vide quand la recherche a tourne sans
   * rien trouver d utile a verifier.
   */
  sources?: AnalysisSource[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  /** null = modele inconnu (ligne anterieure a la tracabilite), PAS « ecrit par un humain ». */
  generated_model?: string | null;
  created_at: string;
}

export interface AnalysisSource {
  title: string;
  url: string;
}

export interface LegalFormAssumption {
  subject: string;
  assumption: string;
  how_to_correct: string;
}

export interface LegalFormAlternative {
  form: string;
  why_not_chosen: string;
}

export interface LegalFormRecommendation {
  id: string;
  project_id: string;
  /** 'micro-entreprise' | 'EI' | 'EURL' | 'SASU' | 'SARL' | 'SAS' */
  recommended_form: string;
  rationale: string;
  points_to_check: string[];
  assumptions: LegalFormAssumption[];
  alternatives: LegalFormAlternative[];
  sources: AnalysisSource[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  generated_model?: string | null;
  created_at: string;
}

export interface BuildPlan {
  id: string;
  project_id: string;
  summary: string;
  estimated_timeline: string;
  milestones: string[];
  key_resources: string[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  /** null = modele inconnu (ligne anterieure a la tracabilite), PAS « ecrit par un humain ». */
  generated_model?: string | null;
  created_at: string;
}

export interface FinancingPlan {
  id: string;
  project_id: string;
  summary: string;
  estimated_budget: string;
  funding_sources: string[];
  budget_breakdown: string[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  /** null = modele inconnu (ligne anterieure a la tracabilite), PAS « ecrit par un humain ». */
  generated_model?: string | null;
  created_at: string;
}

export interface DevelopmentPlan {
  id: string;
  project_id: string;
  summary: string;
  growth_levers: string[];
  key_metrics: string[];
  scaling_risks: string[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  /** null = modele inconnu (ligne anterieure a la tracabilite), PAS « ecrit par un humain ». */
  generated_model?: string | null;
  created_at: string;
}

export interface TransmissionPlan {
  id: string;
  project_id: string;
  summary: string;
  transfer_options: string[];
  key_documentation: string[];
  readiness_checklist: string[];
  /** 'igini' | 'human' — voir Charte IGINI, article 12 de la Constitution. */
  generated_by?: string;
  /** null = modele inconnu (ligne anterieure a la tracabilite), PAS « ecrit par un humain ». */
  generated_model?: string | null;
  created_at: string;
}

export type MemoryCategory = 'objectif' | 'decision' | 'preference' | 'learning' | 'fact' | 'error';

export interface Memory {
  id: string;
  user_id: string;
  project_id: string | null;
  category: MemoryCategory;
  content: string;
  tags: string[];
  created_at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'igini';
  content: string;
  created_at: string;
  /** Projet utilisé pour cette réponse; absent sur les anciens messages. */
  project_id?: string | null;
}

export interface AssistantBriefing {
  project: { id: string; title: string };
  objective: string | null;
  nextStep: {
    title: string;
    status: string | null;
    dueDate: string | null;
    source: 'task' | 'objective' | 'project';
  };
}

export interface Concept {
  id: string;
  user_id: string;
  project_id: string | null;
  name: string;
  description: string | null;
  category: string | null;
  created_at: string;
}

export interface ConceptLink {
  id: string;
  from_concept_id: string;
  to_concept_id: string;
  relation_type: string;
  created_at: string;
}

export interface ConceptGraph {
  nodes: Concept[];
  edges: ConceptLink[];
  /** Concepts qu'aucun lien ne relie — pas une anomalie, une information. */
  isolated: string[];
}

export interface ConceptNeighbourhood {
  center: Concept;
  depth: number;
  nodes: Concept[];
  edges: ConceptLink[];
}

export interface ConceptPath {
  from: Concept;
  to: Concept;
  /** null = aucun lien connu entre les deux, ce qui est une réponse en soi. */
  path: Concept[] | null;
}

export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked';
export type TaskAssignee = 'human' | 'igini';

/**
 * État d'une exécution IA : en attente de validation humaine, validée, refusée ou échouée.
 * `en_cours` : une exécution est partie (le serveur répond 409 « Déjà en cours. » à une
 * seconde) ; l'écran la traite comme une tâche à faire, sans résultat à montrer.
 */
export type AiStatus = 'a_valider' | 'valide' | 'refuse' | 'echec' | 'en_cours';
/** Livrable rédigé par l'IA, ou simples instructions à suivre par la personne. */
export type AiResultKind = 'livrable' | 'instructions';

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  assignee: TaskAssignee;
  source: string;
  // Exécution par IGINI : null tant que rien n'a été lancé sur cette tâche.
  ai_status: AiStatus | null;
  ai_result_kind: AiResultKind | null;
  ai_result: string | null;
  ai_refusal_reason: string | null;
  ai_run_at: string | null;
  // Note libre de la personne, surtout sur une tâche qu'IGINI n'a pas pu faire.
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScoreCard {
  etincelle: number | null;
  construction: number | null;
  evolution: number | null;
  transmission: number | null;
  // null tant qu'aucune étape n'a démarré : un 0 affiché se lirait
  // « fiabilité nulle » alors qu'il n'y a simplement rien à mesurer.
  confiance: number | null;
}

/** Un relevé passé, tel qu'il a été observé ce jour-là. */
export interface ScoreSnapshot extends ScoreCard {
  /** Le jour du relevé, au format ISO (AAAA-MM-JJ). */
  jour: string;
}

export interface ConstitutionArticle {
  id: string;
  slug: string;
  version: string;
  number: number;
  title: string;
  text: string;
  principle: string;
  /** 'enforced' = une règle du moteur le vérifie ; 'declared' = énoncé seul. */
  enforcement: string;
}

export interface ConstitutionRule {
  id: string;
  articleSlug: string;
  severity: string;
  description: string;
}

export interface ConstitutionAuditEntry {
  slug: string;
  title: string;
  enforcement: string;
  /** null = rien en base ne permet de se prononcer sur cet article. */
  measured: string | null;
  violationsLast30Days: number;
}

export interface ConstitutionViolation {
  id: string;
  article_slug: string;
  rule_id: string;
  severity: string;
  action: string;
  detail: string;
  created_at: string;
}

/**
 * Un contrôle de cohérence financière, et ce qu il a trouvé.
 *
 * `count` vaut zéro la plupart du temps, et la ligne existe justement
 * pour ça : un audit qui ne montre que ses trouvailles ne permet pas de
 * distinguer « rien à signaler » de « ce contrôle n existe pas ».
 */
// ── LES CRÉDITS IGINI ──────────────────────────────────────────────────────
//
// Miroir des réponses de backend/src/credits/ (bareme.ts, credits.service.ts).
// Depuis le 2026-10-25 il n'y a plus d'offre payante : tous les outils sont
// gratuits, seules les actions IGINI se paient, en crédits, au prix du barème.

/** Les noms des appels IA, tels que le barème les connaît. */
export type GenerateurIgini =
  | 'analyser'
  | 'former'
  | 'construire'
  | 'financer'
  | 'developper'
  | 'transmettre'
  | 'executer'
  | 'discuter'
  | 'evaluer'
  | 'questionner'
  | 'statuts'
  | 'conformite'
  | 'publier_reseaux';

export interface ActionBareme {
  generateur: GenerateurIgini;
  libelle: string;
  credits: number;
  /** Le chat se paie au message ; tout le reste à l'action lancée. */
  par: 'action' | 'message';
}

export interface BaremeCredits {
  /** 1 crédit = 10 centimes. */
  valeurCreditCentimes: number;
  /** Les crédits offerts à l'inscription. */
  bienvenue: number;
  recharges: Array<{ prixCentimes: number; credits: number }>;
  /** false tant que le paiement par carte n'existe pas. */
  rechargeDisponible: boolean;
  rechargeMessage: string;
  actions: ActionBareme[];
}

export type KindCredit = 'bienvenue' | 'recharge' | 'ajustement_admin' | 'debit' | 'remboursement';

export interface LigneCredits {
  id: string;
  date: string;
  kind: KindCredit | string;
  /** Signé : + crédit, − débit. */
  credits: number;
  generateur: string | null;
  /** Le nom de l'action au barème, quand la ligne en porte une. */
  libelle: string | null;
  /** null : aucun projet (chat, bienvenue…), projet supprimé ou plus visible. */
  projet: { id: string; titre: string } | null;
  /** Le membre de l'équipe qui a lancé l'action dans mon projet ; null quand c'est moi ou Ignitux. */
  acteur: string | null;
  motif: string | null;
}

export interface VueCredits {
  solde: number;
  bareme: BaremeCredits;
  historique: LigneCredits[];
}

export interface CompteCredits {
  id: string;
  email: string;
  creeLe: string | null;
  solde: number;
  /** false : compte d'avant les crédits qui ne s'est pas encore reconnecté. */
  bienvenueVersee: boolean;
}

export interface PageComptesCredits {
  page: number;
  parPage: number;
  total: number;
  comptes: CompteCredits[];
}

// ── L EVALUATION DE FINANCEMENT ────────────────────────────────────────────

export type VerdictEvaluation = 'financable' | 'financable_apres_corrections' | 'pas_financable_en_l_etat';

export type StatutEvaluation = 'en_preparation' | 'echec' | 'en_revue' | 'a_refaire' | 'validee' | 'refusee';

export interface RapportEvaluation {
  verdict: VerdictEvaluation;
  resume: string;
  montantRecherche: { montantEuros: number | null; source: string };
  usageDesFonds: string;
  audit: { connu: string[]; manques: string[] };
  faisabilite: { marche: string; modeleEconomique: string; capacite: string };
  dossier: { piece: string; etat: 'prete' | 'manquante' }[];
  risques: { risque: string; gravite: 'faible' | 'moyenne' | 'forte'; reduction: string }[];
  pistes: { type: string; pourquoi: string }[];
  prochainesEtapes: string[];
}

/** Ce que l entrepreneur voit : verdict, rapport et note restent null tant que ce n est pas validé. */
export interface EvaluationVue {
  id: string;
  status: StatutEvaluation;
  createdAt: string;
  reviewedAt: string | null;
  verdict: VerdictEvaluation | null;
  rapport: RapportEvaluation | null;
  noteIgnitux: string | null;
  motifRefus: string | null;
  motifEchec: string | null;
}

/** Une ligne de la file de revue (administrateur). */
export interface EvaluationEnRevue {
  id: string;
  projetTitre: string;
  entrepreneurEmail: string;
  verdict: VerdictEvaluation | null;
  createdAt: string;
}

export type SectionEvaluation = keyof RapportEvaluation;

export interface TraceEvaluation {
  id: string;
  editor_id: string | null;
  section: string;
  before: unknown;
  after: unknown;
  created_at: string;
}

/** Une évaluation ouverte dans l écran de revue (administrateur). */
export interface EvaluationDetailRevue {
  id: string;
  status: StatutEvaluation;
  projetTitre: string;
  entrepreneurEmail: string;
  createdAt: string;
  rapport: RapportEvaluation | null;
  noteIgnitux: string | null;
  traces: TraceEvaluation[];
  /** À renvoyer avec une correction : le serveur refuse une version périmée (deux onglets). */
  version: string;
  /** Une nouvelle version demandée qui n a pas pu être préparée ; le rapport affiché est le précédent. */
  alerte: string | null;
}

export const VERDICT_EVALUATION_LABEL: Record<VerdictEvaluation, string> = {
  financable: 'Finançable en l’état',
  financable_apres_corrections: 'Finançable après corrections',
  pas_financable_en_l_etat: 'Pas finançable en l’état',
};

// ── LA COMPTABILITE ────────────────────────────────────────────────────────

export const NATURES_DE_COMPTE_COMPTABLE = [
  'actif',
  'passif',
  'capitaux',
  'produit',
  'charge',
] as const;

export interface LedgerAccount {
  id: string;
  code: string;
  label: string;
  kind: string;
  currency: string;
}

export interface LedgerEntryLine {
  id: string;
  account_id: string;
  debit_cents: number;
  credit_cents: number;
  description: string | null;
  account?: { code: string; label: string };
}

export interface LedgerEntry {
  id: string;
  occurred_on: string;
  label: string;
  reference: string | null;
  currency: string;
  lines: LedgerEntryLine[];
}

export interface TrialBalanceLine {
  accountId: string;
  code: string;
  label: string;
  kind: string;
  debitCents: number;
  creditCents: number;
  /** Debit moins credit. Positif pour un solde debiteur. */
  balanceCents: number;
}

export interface TrialBalance {
  currency: string;
  lines: TrialBalanceLine[];
  totalDebitCents: number;
  totalCreditCents: number;
  /** Une comptabilite en partie double equilibre toujours. */
  balanced: boolean;
}

// ── LA BANQUE ──────────────────────────────────────────────────────────────

export const NATURES_DE_COMPTE = [
  'courant',
  'reserve',
  'fiscal',
  'investissement',
  'autre',
] as const;
export type BankAccountKind = (typeof NATURES_DE_COMPTE)[number];

export interface BankAccount {
  id: string;
  label: string;
  kind: string;
  currency: string;
  /** Les quatre derniers caracteres de l IBAN. Jamais l IBAN entier. */
  iban_last4: string | null;
  ledger_account_id: string | null;
  created_at: string;
}

export interface BankTransaction {
  id: string;
  bank_account_id: string;
  /** Signe : negatif pour un debit. */
  amount_cents: number;
  occurred_on: string;
  label: string;
  external_ref: string | null;
  reconciled_entry_id: string | null;
}

export interface BankBalance {
  balanceCents: number;
  movements: number;
  unreconciledCount: number;
  unreconciledCents: number;
}

export interface FinanceAuditFinding {
  code: string;
  label: string;
  /** Pourquoi c est un défaut, et pas une bizarrerie sans conséquence. */
  why: string;
  count: number;
  /** Quelques identifiants concernés. Jamais la liste entière. */
  sample: string[];
}

export interface FinanceAudit {
  checkedAt: string;
  findings: FinanceAuditFinding[];
  clean: boolean;
}

export interface ComplianceRequirement {
  id: string;
  country: string;
  category: string;
  title: string;
  description: string;
  source_name: string;
  source_url: string;
  completed: boolean;
  // Dernier travail d'IGINI sur cette démarche, ou null s'il n'y en a pas.
  ai: ComplianceAiState | null;
}

/** L'état IA tel que la liste de conformité le renvoie (sans les ids). */
export interface ComplianceAiState {
  status: AiStatus;
  result_kind: AiResultKind | null;
  result: string | null;
  refusal_reason: string | null;
}

/** Une ligne d'exécution IA, telle que les routes run/validate/refuse la renvoient. */
export interface ComplianceAiRun {
  project_id: string;
  requirement_id: string;
  status: AiStatus;
  result_kind: AiResultKind | null;
  result: string | null;
  refusal_reason: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Les secteurs proposés, dans l'ordre du référentiel serveur.
 *
 * Dupliqué ici volontairement : le frontend a besoin de la liste pour
 * poser la question, et un appel de plus pour douze chaînes constantes
 * coûterait plus cher que cette duplication. Le serveur reste l'autorité —
 * il refuse une valeur hors liste.
 */
export const SECTEURS_PROJET = [
  'Agriculture',
  'Artisanat',
  'Commerce',
  'Éducation',
  'Énergie',
  'Immobilier',
  'Industrie',
  'Logiciel',
  'Restauration',
  'Santé',
  'Services',
  'Transport',
] as const;

/**
 * Un groupe de démarches, trié par pertinence.
 *
 * Trie, ne filtre pas : la réunion des `requirementIds` de tous les
 * groupes vaut exactement `requirements`. L'écran doit le rendre visible,
 * pas le corriger.
 */
export interface ComplianceGroupe {
  cle: 'secteur' | 'toute-activite' | 'autres-secteurs';
  titre: string;
  precision: string;
  requirementIds: string[];
}

export interface ComplianceChecklist {
  disclaimer: string;
  /** Le pays dont les démarches sont listées. */
  country: string;
  /**
   * L'utilisateur a-t-il déclaré ce pays, ou est-ce une supposition ?
   *
   * À false, la liste est celle de la France par défaut : l'écran doit le
   * dire au lieu de présenter des obligations d'un pays comme étant
   * celles du projet.
   */
  countryDeclared: boolean;
  /** Le secteur du projet, ou null s'il n'a pas été déclaré. */
  sector: string | null;
  requirements: ComplianceRequirement[];
  groupes: ComplianceGroupe[];
}

export type MarketplaceRole = 'mentor' | 'investisseur';

export interface MarketplaceProfile {
  id: string;
  user_id: string;
  role: MarketplaceRole;
  headline: string;
  bio: string | null;
  expertise: string[];
  created_at: string;
  updated_at: string;
  /**
   * L'annuaire ne porte plus l'adresse email : une requête livrait tous les
   * inscrits, et rien ne l'affichait. On écrit à quelqu'un par la mise en
   * relation interne, pas en lui prenant son adresse (article 13).
   */
  user?: { id: string; profile: { display_name: string | null } | null };
}

export interface MarketplaceContact {
  id: string;
  from_user_id: string;
  to_profile_id: string;
  message: string;
  created_at: string;
  from_user?: { id: string; email: string };
}

export interface AutomationRun {
  id: string;
  project_id: string;
  tasks_created_count: number;
  tasks_closed_count: number;
  concept_links_created_count: number;
  created_at: string;
}

export type FinancingSource = 'ignitux' | 'porteur' | 'pret' | 'subvention' | 'autre';

export interface FinancingRound {
  id: string;
  project_id: string;
  source: FinancingSource;
  amount_cents: number;
  occurred_at: string;
  note: string | null;
}

export interface EquityHolderShare {
  holderId: string;
  name: string;
  isFounder: boolean;
  /** null = aucun événement ne fixe sa part ; ce n'est pas zéro. */
  shareBasisPoints: number | null;
}

export interface CapTable {
  notice: string;
  holders: EquityHolderShare[];
  totalBasisPoints: number;
  /** Non nul = la répartition saisie est incomplète. Jamais normalisé. */
  discrepancyBasisPoints: number;
  /** null quand la répartition est incomplète : on ne se prononce pas. */
  founderHasMajority: boolean | null;
  founderTrajectory: Array<{ occurredAt: string; shareBasisPoints: number }>;
}

export type ParticipationAgreementStatus = 'actif' | 'transmis' | 'clos';
export type ParticipationMilestoneStatus = 'prevu' | 'valide' | 'execute' | 'abandonne';
export type ParticipationPhase = 'partagee' | 'transmise' | 'inconnue';

export interface ParticipationAgreement {
  id: string;
  project_id: string;
  initial_founder_bps: number;
  initial_ignitux_bps: number;
  /** Le droit sur les dividendes distribués, propre à l'accord. Jamais du capital. */
  dividend_right_bps: number;
  status: ParticipationAgreementStatus;
  effective_on: string;
  contract_reference: string | null;
  ecosystem_offre: string;
  transmitted_on: string | null;
}

export interface ParticipationMilestone {
  id: string;
  position: number;
  label: string | null;
  /** La part d'IGNITUX visée APRÈS le palier, en points de base. */
  target_ignitux_bps: number;
  /** Écrites pour ce projet. Vide = « à définir » : rien n'est inventé. */
  conditions: string[];
  status: ParticipationMilestoneStatus;
  validated_at: string | null;
  validation_note: string | null;
  founder_acknowledged_at: string | null;
  effective_on: string | null;
}

export interface DividendRightEntry {
  id: string;
  distributed_cents: number;
  right_bps: number;
  due_cents: number;
  occurred_on: string;
  status: 'du' | 'regle';
  settled_on: string | null;
  note: string | null;
}

export interface ParticipationViewer {
  /** Pour l'affichage seulement : chaque écriture est revérifiée par le serveur. */
  isIgnituxOperator: boolean;
}

export interface ParticipationView {
  /** null = ce projet n'a pas d'accord de participation. */
  agreement: ParticipationAgreement | null;
  viewer: ParticipationViewer;
  notice?: string;
  phase?: ParticipationPhase;
  /** COUCHE 1 — le capital. */
  capital?: Pick<CapTable, 'holders' | 'totalBasisPoints' | 'discrepancyBasisPoints' | 'founderHasMajority'>;
  history?: Array<{ holderName: string; shareBasisPoints: number; reason: string; occurredAt: string }>;
  milestones?: ParticipationMilestone[];
  /** COUCHE 2 — le droit économique, séparé du capital. */
  dividendRight?: {
    rightBasisPoints: number;
    active: boolean;
    entries: DividendRightEntry[];
    totalDueCents: number;
    totalSettledCents: number;
  };
  /** COUCHE 3 — l'accès à l'écosystème, défini par l'accord. */
  ecosystem?: { offre: string; label: string; active: boolean };
}

export interface DividendDistribution {
  id: string;
  holder_id: string;
  amount_cents: number;
  occurred_at: string;
  note: string | null;
  holder?: { id: string; name: string };
}

export interface EquityEvent {
  id: string;
  holder_id: string;
  share_basis_points: number;
  reason: string;
  occurred_at: string;
  holder?: { id: string; name: string };
}

export type BillingType = 'devis' | 'facture' | 'avoir';
export type BillingStatus = 'brouillon' | 'emis' | 'paye' | 'annule' | 'refuse';
export type BillingMethod = 'virement' | 'especes' | 'carte' | 'cheque' | 'autre';

export interface BillingLine {
  id: string;
  position: number;
  label: string;
  quantity_milli: number;
  unit_price_cents: number;
  /** Points de base : 2000 = 20 %, 550 = 5,5 %. */
  vat_rate_basis_points: number;
}

export interface BillingPayment {
  id: string;
  amount_cents: number;
  method: BillingMethod;
  received_at: string;
  note: string | null;
}

export interface BillingDocument {
  id: string;
  type: BillingType;
  number: string;
  status: BillingStatus;
  client_name: string;
  client_details: string | null;
  /** Identité légale de l'émetteur, figée à l'émission ; null sans fiche d'immatriculation. */
  issuer_details?: string | null;
  notes: string | null;
  issued_at: string | null;
  due_at: string | null;
  corrects_id: string | null;
  lines: BillingLine[];
  payments?: BillingPayment[];
  totals: { subtotalCents: number; vatCents: number; totalCents: number };
  remainingCents: number;
}

export interface BillingList {
  disclaimer: string;
  documents: BillingDocument[];
}

export interface BillingLegalNotice {
  disclaimer: string;
  enforcedRules: string[];
}

export type CrmStage = 'nouveau' | 'contacte' | 'qualifie' | 'proposition' | 'gagne' | 'perdu';
export type CrmKind = 'prospect' | 'client' | 'partenaire' | 'autre';
export type CrmChannel = 'appel' | 'email' | 'rendez_vous' | 'note';

export interface CrmCompany {
  id: string;
  owner_id: string;
  name: string;
  sector: string | null;
  website: string | null;
  notes: string | null;
  contacts?: CrmContact[];
}

export interface CrmContact {
  id: string;
  owner_id: string;
  company_id: string | null;
  project_id: string | null;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  role: string | null;
  kind: CrmKind;
  stage: CrmStage;
  notes: string | null;
  created_at: string;
  company?: CrmCompany | null;
  interactions?: CrmInteraction[];
}

export interface CrmInteraction {
  id: string;
  contact_id: string;
  channel: CrmChannel;
  summary: string;
  occurred_at: string;
  created_at: string;
}

export interface CrmPipeline {
  total: number;
  stages: Array<{ stage: CrmStage; label: string; count: number }>;
}

export const STOCK_UNITS = ['unite', 'kg', 'litre', 'heure', 'autre'] as const;
export type StockUnit = (typeof STOCK_UNITS)[number];

export interface StockItem {
  id: string;
  owner_id: string;
  project_id: string | null;
  name: string;
  unit: string;
  // Prisma sérialise un Decimal en chaîne (via son toJSON) : jamais un number.
  quantity: string;
  alert_below: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface StockMovement {
  id: string;
  item_id: string;
  quantity: string;
  reason: string | null;
  occurred_on: string;
  created_at: string;
}

export interface BoutiqueEnLigneEtat {
  connectee: boolean;
  shopDomain: string | null;
  forfaitDeclare: string | null;
  prixDeclareCentimes: number | null;
  connectedAt: string | null;
}

export interface ShopifyProduct {
  id: string;
  title: string;
  status: string;
  totalInventory: number;
}

export interface ShopifyOrder {
  id: string;
  name: string;
  displayFinancialStatus: string;
  totalPriceCents: number;
  currency: string;
  createdAt: string;
}

export interface AgendaEvent {
  id: string;
  owner_id: string;
  project_id: string | null;
  contact_id: string | null;
  title: string;
  location: string | null;
  note: string | null;
  occurred_at: string;
  created_at: string;
  updated_at: string | null;
}

// Un rendez-vous et une échéance de tâche sont deux concepts différents —
// `GET /agenda` les fusionne dans une seule liste triée par date, mais
// chaque item garde son `type` et son id d'origine (jamais fusionnés en un
// seul modèle).
export type AgendaItem =
  | {
      type: 'evenement';
      id: string;
      title: string;
      date: string;
      location: string | null;
      note: string | null;
      projectId: string | null;
      contactId: string | null;
    }
  | {
      type: 'echeance';
      id: string;
      title: string;
      date: string;
      projectId: string;
      status: string;
    };

export interface CashRegisterEntry {
  id: string;
  owner_id: string;
  occurred_on: string;
  cash_cents: number;
  card_cents: number;
  vat_cents: number;
  note: string | null;
  source: string;
  ledger_entry_id: string | null;
  created_at: string;
}

export interface RealEstateProperty {
  id: string;
  owner_id: string;
  project_id: string | null;
  label: string;
  address: string | null;
  balance_cents: number;
  created_at: string;
  updated_at: string | null;
}

export interface RealEstateMovement {
  id: string;
  property_id: string;
  amount_cents: number;
  reason: string | null;
  occurred_on: string;
  created_at: string;
}

export interface FleetVehicle {
  id: string;
  owner_id: string;
  label: string;
  plate: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface FleetEntry {
  id: string;
  vehicle_id: string;
  cost_cents: number;
  odometer_km: number | null;
  reason: string | null;
  occurred_on: string;
  created_at: string;
}

export interface FleetEntries {
  entries: FleetEntry[];
  totalCostCents: number;
  costPerKmCents: number | null;
}

export interface AdCampaign {
  id: string;
  owner_id: string;
  label: string;
  channel: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface AdCampaignEntry {
  id: string;
  campaign_id: string;
  spent_cents: number;
  leads: number;
  note: string | null;
  occurred_on: string;
  created_at: string;
}

export interface AdCampaignEntries {
  entries: AdCampaignEntry[];
  totalSpentCents: number;
  totalLeads: number;
  costPerLeadCents: number | null;
}

/** L'application est-elle ouverte à cette personne, et quels réseaux le serveur sait-il joindre ? */
export interface SocialAccess {
  ouvert: boolean;
  instagram: boolean;
  tiktok: boolean;
}

export interface SocialAccount {
  id: string;
  platform: 'instagram' | 'tiktok';
  username: string | null;
  connected_at: string;
  token_expires_at: string | null;
}

export interface SocialPost {
  id: string;
  owner_id: string;
  platform: 'instagram' | 'tiktok';
  caption: string;
  media_url: string;
  media_type: 'image' | 'video';
  media_duration_seconds: number | null;
  privacy_level: string | null;
  allow_comments: boolean;
  allow_duet: boolean;
  allow_stitch: boolean;
  brand_organic: boolean;
  brand_content: boolean;
  music_consent_at: string | null;
  /** `finalizing` : un Reel Instagram prêt, en train de partir (quelques secondes). */
  status: 'draft' | 'publishing' | 'finalizing' | 'published' | 'failed';
  platform_post_id: string | null;
  /** Instagram vidéo : le conteneur que Meta prépare avant la publication. */
  media_container_id: string | null;
  error: string | null;
  published_at: string | null;
  created_at: string;
}

export type WorkflowConditionType = 'always' | 'stage_exists' | 'tasks_done' | 'manual';
export type WorkflowActionType = 'none' | 'create_task';

export interface WorkflowStep {
  id: string;
  workflow_id: string;
  position: number;
  title: string;
  description: string | null;
  condition_type: WorkflowConditionType;
  condition_value: string | null;
  action_type: WorkflowActionType;
  action_value: string | null;
}

export interface WorkflowRun {
  id: string;
  workflow_id: string;
  project_id: string;
  status: 'running' | 'blocked' | 'completed';
  current_position: number;
  started_at: string;
  completed_at: string | null;
}

export interface WorkflowDefinition {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  created_at: string;
  steps: WorkflowStep[];
  runs: WorkflowRun[];
}

export interface WorkflowTemplate {
  slug: string;
  name: string;
  description: string;
  stepCount: number;
}

export interface WorkflowEvent {
  id: string;
  run_id: string;
  step_position: number;
  type: string;
  detail: string;
  created_at: string;
}

export interface WorkflowAdvanceResult {
  run: { id: string; status: string; current_position: number };
  stepsCompleted: Array<{ position: number; title: string; reason: string }>;
  blockedReason: string | null;
  tasksCreated: Array<{ id: string; title: string }>;
}

export interface AutomationRunResult {
  run: AutomationRun;
  tasksCreated: Task[];
  tasksClosed: Task[];
  conceptLinksCreated: ConceptLink[];
}

/** En-tête d'autorisation seulement s'il y a un jeton : les routes publiques
 * doivent répondre à une personne déconnectée, pas la renvoyer au login. */
function enTeteFacultatif(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ── RÔLES ET ESPACES ────────────────────────────────────────────────────────

export type RoleId =
  | 'entrepreneur'
  | 'investisseur'
  | 'mentor'
  | 'expert'
  | 'partenaire'
  | 'administrateur';

export interface RoleDefinition {
  id: RoleId;
  label: string;
  summary: string;
  /** false = le rôle est prévu par l'architecture mais ne mène nulle part. */
  available: boolean;
  home: string | null;
  domains: string[];
  held: boolean;
}

/** Un rôle non pris pour lequel des données existent déjà. */
export interface RoleSuggestion {
  role: RoleId;
  detail: string;
  count: number;
}

export interface MyRoles {
  roles: RoleId[];
  activeRole: RoleId | null;
  suggestions: RoleSuggestion[];
  catalogue: RoleDefinition[];
}

// ── APPLICATIONS ────────────────────────────────────────────────────────────
// Le lanceur : ce qu'une personne voit en ouvrant Ignitux. Calculé par le
// serveur (`backend/src/applications/activation.ts`) ; l'interface l'affiche
// tel quel et ne décide de rien.

export type ApplicationCategorie =
  | 'creer'
  | 'vendre'
  | 'gerer'
  | 'investir'
  | 'reseau'
  | 'reglages';

export interface ApplicationVue {
  id: string;
  nom: string;
  resume: string;
  categorie: ApplicationCategorie;
  route: string | null;
  horsOffre: boolean;
}

export interface ApplicationSuggeree extends ApplicationVue {
  raison: string;
}

export interface ApplicationPrevue extends ApplicationVue {
  pourToi: boolean;
  cadre: string | null;
}

export interface Lanceur {
  applications: ApplicationVue[];
  suggestions: ApplicationSuggeree[];
  reglages: ApplicationVue[];
  prevues: ApplicationPrevue[];
  /** Les applications disponibles qui ne sont pas sur le bureau. */
  boutique: ApplicationVue[];
  rolesRetenus: RoleId[];
}

export type ChoixBureau = 'ajoutee' | 'retiree';

export interface InvestorSpaceLine {
  financedProjectId: string;
  projectId: string | null;
  projectTitle: string;
  status: string;
  investedCents: number;
  repaidCents: number;
  dividendsCents: number;
  gainsCents: number;
  netCents: number;
  /** Part détenue aujourd'hui, en points de base. null = aucune part. */
  shareBasisPoints: number | null;
  shareNotice: string | null;
  participations: number;
}

export interface InvestorSpace {
  role: 'investisseur';
  investorId: string | null;
  displayName: string | null;
  global: {
    investedCents: number;
    repaidCents: number;
    dividendsCents: number;
    gainsCents: number;
    netCents: number;
    projectCount: number;
  };
  lines: InvestorSpaceLine[];
  notice: string;
}

export interface EntrepreneurSpace {
  role: 'entrepreneur';
  projects: Array<{
    id: string;
    title: string;
    description: string | null;
    isPublic: boolean;
    updatedAt: string | null;
  }>;
  counts: { projects: number; publicProjects: number; contacts: number; issuedDocuments: number };
  notice: string;
}

// ── FINANCEMENT D'UN PROJET, CÔTÉ PORTEUR ───────────────────────────────────

export interface FinancedProject {
  id: string;
  project_id: string | null;
  project_title: string;
  target_cents: number | null;
  /** 'ouvert' | 'finance' | 'en_remboursement' | 'solde' | 'arrete' */
  status: string;
  opened_on: string;
  note: string | null;
}

export interface InvestorRow {
  id: string;
  user_id: string | null;
  /** 'personne' | 'societe' | 'ignitux' */
  kind: string;
  display_name: string;
  note: string | null;
}

export interface ParticipationRow {
  id: string;
  investor_id: string;
  financed_project_id: string;
  invested_cents: number;
  /** La part accordée le jour de l'apport. null = l'apport ne donnait pas de part. */
  share_basis_points_granted: number | null;
  equity_holder_id: string | null;
  /** 'active' | 'cedee' | 'soldee' */
  status: string;
  occurred_on: string;
  note: string | null;
  investor?: InvestorRow;
  financed_project?: FinancedProject & { project?: { title: string } | null };
}

export interface InvestorMovement {
  id: string;
  financed_project_id: string;
  investor_id: string;
  participation_id: string | null;
  /** 'investissement' | 'remboursement_capital' | 'dividende' | 'gain' | 'correction' */
  kind: string;
  /** Signé : négatif = l'investisseur verse. */
  amount_cents: number;
  occurred_on: string;
  reference: string | null;
  note: string | null;
  corrects_movement_id: string | null;
  distribution_id: string | null;
}

export interface ProjectFinancingRegister {
  /** null = le projet n'a jamais été ouvert au financement. */
  financedProject: FinancedProject | null;
  raisedCents: number;
  participations: ParticipationRow[];
  movements: InvestorMovement[];
  totals: {
    investedCents: number;
    repaidCents: number;
    dividendsCents: number;
    gainsCents: number;
    netCents: number;
  };
}

export interface PortfolioTotals {
  investedCents: number;
  repaidCents: number;
  dividendsCents: number;
  gainsCents: number;
  netCents: number;
}

export interface ProjectPortfolioLine {
  financedProjectId: string;
  projectId: string | null;
  projectTitle: string;
  status: string;
  participations: number;
  totals: PortfolioTotals;
}

export interface InvestorPortfolio {
  investorId: string;
  displayName: string;
  global: PortfolioTotals;
  parProjet: ProjectPortfolioLine[];
}

// ── CONSOMMATION IA ─────────────────────────────────────────────────────────

export interface AiUsageMonth {
  periode: { depuis: string; jusqua: string };
  appels: number;
  tokens: { entree: number; sortie: number; dont_reflexion: number };
  cout: {
    euros: number | null;
    grille_du: string;
    estimation: boolean;
    modeles_non_tarifes: string[];
  };
  par_generateur: Array<{
    generateur: string;
    appels: number;
    tokens_entree: number;
    tokens_sortie: number;
    dont_reflexion: number;
    cout_euros: number | null;
  }>;
  quota: {
    autorise: boolean;
    plafond_atteint: boolean;
    message: string | null;
    bientot_atteint: boolean;
    /**
     * null = plafond non applicable, pas « il reste de la marge ». `analyses`
     * vaut toujours null depuis les crédits IGINI (2026-10-25) : plus
     * d'analyses incluses, ce qui reste se lit dans `GET /credits`. `euros` est
     * ce qui reste avant le garde-fou de coût (anti-abus).
     */
    restant: { analyses: number | null; euros: number | null };
    plafonds: {
      /** Toujours null depuis les crédits IGINI. */
      analyses_par_mois: number | null;
      euros_par_mois: number | null;
    };
  };
}

export interface AiUsageHistory {
  limite: number;
  grille_du: string;
  appels: Array<{
    id: string;
    quand: string | null;
    generateur: string;
    modele: string;
    projet_id: string | null;
    tokens_entree: number;
    tokens_sortie: number;
    dont_reflexion: number | null;
    duree_ms: number;
    /** null = ce modèle échappe à la grille ; ce n'est pas zéro. */
    cout_euros: number | null;
  }>;
}

// ── LE PARCOURS : DÉCOUVRIR → CONSTRUIRE → TRANSMETTRE ──────────────────────

export type JourneyPhase = 'decouvrir' | 'construire' | 'transmettre';

export type JourneySection =
  | 'analyse'
  | 'construction'
  | 'taches'
  | 'memoire'
  | 'connaissances'
  | 'score'
  | 'conformite'
  | 'developpement'
  | 'financement'
  | 'processus'
  | 'automatisation'
  | 'capital'
  | 'transmission'
  | 'collaborateurs';

export interface JourneyStep {
  id: string;
  /** L'action, à l'impératif. */
  titre: string;
  /** Pourquoi celle-ci, et pas une autre. */
  pourquoi: string;
  section: JourneySection;
}

/**
 * Un chiffre du tableau de bord.
 *
 * `valeur` à null veut dire « pas de source », jamais zéro : l'écran
 * affiche un tiret et la précision dit pourquoi.
 */
export interface JourneyRepere {
  cle: 'etincelle' | 'taches' | 'etapes' | 'financement';
  label: string;
  valeur: string | null;
  precision: string;
}

export type JourneyEtatEtape = 'fait' | 'en-cours' | 'a-venir';

export interface JourneyEtapeGuide {
  id: string;
  label: string;
  etat: JourneyEtatEtape;
}

export interface JourneyView {
  phase: JourneyPhase;
  phaseLabel: string;
  /** Les quelques chiffres du haut de page. Quatre au maximum. */
  reperes: JourneyRepere[];
  /** null = rien ne se déduit. Le produit le dit au lieu d'inventer. */
  nextStep: JourneyStep | null;
  /** Toutes les étapes du chemin et leur état, pour le guide pas à pas. */
  guide: JourneyEtapeGuide[];
  visible: Array<{ section: JourneySection; label: string; phase: JourneyPhase }>;
  locked: Array<{
    section: JourneySection;
    label: string;
    phase: JourneyPhase;
    /** Ce qui l'ouvrira. Jamais « bientôt ». */
    condition: string;
  }>;
}

/** Le parcours d un projet, reduit a ce qu une liste doit montrer. */
export interface ProjectJourneySummary {
  projectId: string;
  title: string;
  phase: string;
  /** null = aucune etape deduite. On ne remplit pas le vide. */
  nextStep: string | null;
}

// ── LE PROFIL ───────────────────────────────────────────────────────────────

/** Où — et donc quand — un champ est demandé. */
export type ProfileMoment = 'accueil' | 'premier-projet' | 'au-besoin';

export interface ProfileField {
  id: string;
  label: string;
  /** La question, telle qu'on la pose à la personne. */
  question: string;
  /** À quoi sert la réponse. Toujours affiché sous le champ. */
  purpose: string;
  /** Ce que remplir ce champ change concrètement. null si rien encore. */
  unlocks: string | null;
  roles: string[];
  moment: ProfileMoment;
  kind: 'texte' | 'texte-long' | 'choix' | 'liste';
  options?: string[];
  countsTowardCompletion: boolean;
}

export type ProfileValues = Record<string, string | string[] | null>;

export interface ProfileCompletion {
  percent: number;
  filled: number;
  total: number;
  /** Ce qui manque, et ce que chacun ouvrirait. */
  missing: Array<{ id: string; label: string; question: string; unlocks: string | null }>;
}

export interface ProfileView {
  values: ProfileValues;
  completion: ProfileCompletion;
  fields: ProfileField[];
}

// ── ÉQUIPE : L'ESPACE ARGENT ────────────────────────────────────────────────
// Les espaces où je peux travailler l'argent (facturation, comptabilité,
// banque, caisse). Forme : backend/src/equipe/espace.service.ts.

/** Un espace où je peux travailler. Le premier est toujours « Mon espace ». */
/** Une ligne du journal de mon équipe dans mon argent (`GET /espaces/activite`). */
export interface ActiviteEquipe {
  date: string | null;
  /** Nom affiché de l'acteur, sinon « un membre ». */
  acteur: string;
  methode: string;
  chemin: string;
  statut: number;
}

export interface EspaceListe {
  ownerId: string;
  nom: string;
  /** `['proprietaire']` pour « Mon espace » ; sinon mes rôles chez ce propriétaire (comptable, associe). */
  roles: string[];
}

/**
 * Pourquoi un de mes comptables ou associés a (ou n'a pas) accès à mon
 * argent — voir backend/src/equipe/acces-argent.ts.
 */
export type RaisonAccesArgent = 'active_par_toi' | 'automatique' | 'coupe_par_toi' | 'a_activer';

/** Un de mes comptables ou associés et son accès à mon argent (`GET /espaces/acces-argent`). */
export interface MembreAccesArgent {
  memberId: string;
  /** Nom affiché, sinon l'e-mail. */
  nom: string;
  email: string;
  roles: string[];
  acces: boolean;
  raison: RaisonAccesArgent;
}

// ── LE CV DÉCRIT ────────────────────────────────────────────────────────────

export interface CvExperience {
  poste: string;
  entreprise: string | null;
  /** AAAA-MM */
  debut: string | null;
  /** AAAA-MM ; null quand le poste est en cours. */
  fin: string | null;
  enCours: boolean;
  description: string | null;
}

export interface CvFormation {
  diplome: string;
  etablissement: string | null;
  annee: number | null;
}

export interface Cv {
  experiences: CvExperience[];
  formations: CvFormation[];
}

// ── LE QUESTIONNAIRE DU PROJET ──────────────────────────────────────────────

export interface EtapeQuestionnaire {
  id: string;
  titre: string;
  intro: string;
}

export interface QuestionProjet {
  id: string;
  etape: string;
  label: string;
  question: string;
  purpose: string;
  kind: 'choix' | 'liste' | 'texte' | 'texte-long';
  options?: string[];
  longueurMax?: number;
  visibleSi?: { question: string; parmi: string[] };
}

export interface QuestionIgini {
  id: string;
  question: string;
  pourquoi: string | null;
  reponse: string | null;
}

export interface Questionnaire {
  etapes: EtapeQuestionnaire[];
  questions: QuestionProjet[];
  reponses: Record<string, string | string[]>;
  termine: boolean;
  questionsIginiPreparees: boolean;
  questionsIgini: QuestionIgini[];
}

export const api = {
  getBuybackProgress: (token: string, projectId: string) =>
    request<BuybackProgress>(`/projects/${projectId}/financing/buyback`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  setBuybackObjective: (token: string, projectId: string, kind: string, definition: string) =>
    request<unknown>(`/projects/${projectId}/financing/buyback`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ kind, definition }),
    }),

  declareBuybackObjective: (
    token: string,
    projectId: string,
    kind: string,
    reachedAt: string | null,
    evidence?: string,
  ) =>
    request<unknown>(`/projects/${projectId}/financing/buyback/${kind}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reachedAt, evidence }),
    }),

  /** Sans jeton : l'état d'une fonctionnalité n'est pas une donnée personnelle. */
  getIginiStatus: () => request<IginiStatus>('/igini/status'),

  /**
   * `acceptCgu` est typé `true` : l'appelant doit avoir réellement recueilli
   * la case des conditions d'utilisation. La version envoyée est celle que la
   * page affiche ; le serveur enregistre les deux.
   */
  signup: (email: string, password: string, captchaToken: string, acceptCgu: true) =>
    request<User>('/users/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, captchaToken, acceptCgu, cguVersion: CGU_VERSION }),
    }),

  /**
   * La case anti-robot de l'inscription a échoué chez le visiteur : on prévient
   * le serveur, qui relaie l'alerte. Hors de `request` exprès : rien à mettre
   * en file hors ligne, rien à afficher si l'envoi lui-même échoue.
   */
  signalerEchecAntiRobot: (code: string): void => {
    void fetch(`${API_URL}/signalements/inscription`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      keepalive: true,
    }).catch(() => {});
  },

  login: (email: string, password: string) =>
    request<{ accessToken: string; refreshToken: string; user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  // Échange un jeton de rafraîchissement (30 jours) contre une nouvelle
  // paire — pour qu'un client (l'application mobile, à venir) puisse
  // regagner un jeton d'accès sans redemander le mot de passe. Pas encore
  // appelé automatiquement par `lib/auth.tsx` : câblage laissé au client qui
  // en aura l'usage.
  refreshAccessToken: (refreshToken: string) =>
    request<{ accessToken: string; refreshToken: string; user: User }>('/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    }),

  logout: (refreshToken: string) =>
    request<void>('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    }),

  forgotPassword: async (email: string) => {
    await request<void>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  resetPassword: async (token: string, newPassword: string) => {
    await request<{ success: boolean }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    });
  },

  verifyEmail: async (token: string) => {
    await request<{ success: boolean }>('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  },

  resendVerification: async (email: string) => {
    await request<void>('/auth/verify-email/resend', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  /**
   * Droit d'accès. `skipOfflineCache` est indispensable ici : sans lui, tout
   * le CRM de la personne — donc des coordonnées de tiers — serait recopié
   * en clair dans le stockage du navigateur.
   */
  exportMyData: (token: string) =>
    request<UserDataExport>(
      '/users/me/export',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  getDeletionPreview: (token: string) =>
    request<DeletionPreview>(
      '/users/me/deletion-preview',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  deleteMyAccount: async (token: string, password: string) => {
    await request<void>('/users/me', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ password }),
    });
  },

  changePassword: async (token: string, currentPassword: string, newPassword: string) => {
    await request<void>('/auth/me/password', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  },

  listProjects: (token: string) =>
    request<Project[]>('/projects', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listArchivedProjects: (token: string) =>
    request<Project[]>('/projects/archives', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  archiveProject: (token: string, id: string) =>
    request<Project>(`/projects/${id}/archiver`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  restoreProject: (token: string, id: string) =>
    request<Project>(`/projects/${id}/restaurer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getProject: (token: string, id: string) =>
    request<Project>(`/projects/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  confirmerFormeJuridique: (token: string, projectId: string, legalForm: string | null) =>
    request<Project>(`/projects/${projectId}/forme-juridique`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ legalForm }),
    }),

  getStatuts: (token: string, projectId: string) =>
    request<CompanyBylaws | null>(`/projects/${projectId}/statuts`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  genererStatuts: (token: string, projectId: string, dto: GenerateBylawsInput) =>
    request<CompanyBylaws>(`/projects/${projectId}/statuts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(dto),
    }),

  modifierStatuts: (token: string, projectId: string, content: string) =>
    request<CompanyBylaws>(`/projects/${projectId}/statuts`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content }),
    }),

  regenererStatuts: (token: string, projectId: string, dto: GenerateBylawsInput) =>
    request<CompanyBylaws>(`/projects/${projectId}/statuts/regenerer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(dto),
    }),

  retenirStatuts: (token: string, projectId: string) =>
    request<CompanyBylaws>(`/projects/${projectId}/statuts/retenir`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  /** Retenue -> brouillon, accepté par le serveur seulement si la forme confirmée a changé depuis. */
  deverrouillerStatuts: (token: string, projectId: string) =>
    request<CompanyBylaws>(`/projects/${projectId}/statuts/deverrouiller`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  /**
   * Le PDF est protégé par le jeton : pas de lien `<a href>` direct. On
   * récupère les octets avec l'en-tête Authorization, puis l'appelant
   * déclenche le téléchargement via un lien temporaire vers un blob.
   */
  telechargerStatutsPdf: async (token: string, projectId: string): Promise<Blob> => {
    const res = await fetch(`${API_URL}/projects/${projectId}/statuts/pdf`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new ApiError('Impossible de télécharger le PDF.', res.status);
    }
    return res.blob();
  },

  getDossierCreation: (token: string, projectId: string) =>
    request<DossierCreation>(`/projects/${projectId}/dossier-creation`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  cocherPiecesDossier: (token: string, projectId: string, checkedItems: string[]) =>
    request<DossierCreation>(`/projects/${projectId}/dossier-creation`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ checkedItems }),
    }),

  marquerDossierDepose: (token: string, projectId: string, filingReference?: string) =>
    request<DossierCreation>(`/projects/${projectId}/dossier-creation/depose`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(filingReference ? { filingReference } : {}),
    }),

  rouvrirDossier: (token: string, projectId: string) =>
    request<DossierCreation>(`/projects/${projectId}/dossier-creation/rouvrir`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  /** Même principe que le PDF des statuts : protégé par le jeton, récupéré en blob. */
  telechargerDossierPdf: async (token: string, projectId: string): Promise<Blob> => {
    const res = await fetch(`${API_URL}/projects/${projectId}/dossier-creation/pdf`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new ApiError('Impossible de télécharger le récapitulatif.', res.status);
    }
    return res.blob();
  },

  demanderEvaluation: (token: string, projectId: string) =>
    request<EvaluationVue>(`/projects/${projectId}/evaluations-financement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getEvaluations: (token: string, projectId: string) =>
    request<EvaluationVue[]>(
      `/projects/${projectId}/evaluations-financement`,
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  /** Même principe que le PDF des statuts : protégé par le jeton, récupéré en blob. */
  telechargerEvaluationPdf: async (token: string, projectId: string, evaluationId: string): Promise<Blob> => {
    const res = await fetch(`${API_URL}/projects/${projectId}/evaluations-financement/${evaluationId}/pdf`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new ApiError('Impossible de télécharger le dossier de financement.', res.status);
    }
    return res.blob();
  },

  getEvaluationsEnRevue: (token: string) =>
    request<EvaluationEnRevue[]>(
      '/evaluations-financement/revue',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  getEvaluationRevue: (token: string, id: string) =>
    request<EvaluationDetailRevue>(
      `/evaluations-financement/revue/${id}`,
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  modifierEvaluation: (
    token: string,
    id: string,
    changements: { section: SectionEvaluation; valeur: unknown }[],
    noteIgnitux?: string | null,
    version?: string,
  ) =>
    request<EvaluationDetailRevue>(`/evaluations-financement/revue/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ changements, noteIgnitux, version }),
    }),

  validerEvaluation: (token: string, id: string) =>
    request<void>(`/evaluations-financement/revue/${id}/valider`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  refaireEvaluation: (token: string, id: string, consigne: string) =>
    request<void>(`/evaluations-financement/revue/${id}/refaire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ consigne }),
    }),

  refuserEvaluation: (token: string, id: string, motif: string) =>
    request<void>(`/evaluations-financement/revue/${id}/refuser`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ motif }),
    }),

  getImmatriculation: (token: string, projectId: string) =>
    request<EtatImmatriculation>(`/projects/${projectId}/immatriculation`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  enregistrerImmatriculation: (token: string, projectId: string, saisie: SaisieImmatriculation) =>
    request<EtatImmatriculation>(`/projects/${projectId}/immatriculation`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(saisie),
    }),

  supprimerImmatriculation: (token: string, projectId: string) =>
    request<EtatImmatriculation>(`/projects/${projectId}/immatriculation`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getCapitalImmatriculation: (token: string, projectId: string) =>
    request<EtatCapitalImmatriculation>(`/projects/${projectId}/immatriculation/capital`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  /** Seulement sur un clic confirmé : écrit dans la comptabilité de la personne. */
  enregistrerCapitalImmatriculation: (token: string, projectId: string, confirmation: ConfirmationCapital) =>
    request<EtatCapitalImmatriculation & { entryId: string }>(`/projects/${projectId}/immatriculation/capital`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(confirmation),
    }),

  createProject: (token: string, title: string, description: string) =>
    request<Project>('/projects', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title, description: description || undefined }),
    }),

  updateProject: (token: string, id: string, title: string, description: string) =>
    request<Project>(`/projects/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title, description: description || undefined }),
    }),

  deleteProject: async (token: string, id: string) => {
    await request<void>(`/projects/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  analyzeProject: (token: string, id: string) =>
    request<Analysis>(`/projects/${id}/analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getEnchainement: (token: string, id: string) =>
    request<VueEnchainement>(`/projects/${id}/enchainement`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  /** Rend la vue tout de suite : les étapes continuent sur le serveur. */
  lancerEnchainement: (token: string, id: string) =>
    request<VueEnchainement>(`/projects/${id}/enchainement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listAnalyses: (token: string, id: string) =>
    request<Analysis[]>(`/projects/${id}/analyses`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createBuildPlan: (token: string, id: string) =>
    request<BuildPlan>(`/projects/${id}/plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listBuildPlans: (token: string, id: string) =>
    request<BuildPlan[]>(`/projects/${id}/plans`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createFinancingPlan: (token: string, id: string) =>
    request<FinancingPlan>(`/projects/${id}/financing-plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listFinancingPlans: (token: string, id: string) =>
    request<FinancingPlan[]>(`/projects/${id}/financing-plans`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  recommendLegalForm: (token: string, id: string) =>
    request<LegalFormRecommendation>(`/projects/${id}/legal-form`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listLegalFormRecommendations: (token: string, id: string) =>
    request<LegalFormRecommendation[]>(`/projects/${id}/legal-forms`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createDevelopmentPlan: (token: string, id: string) =>
    request<DevelopmentPlan>(`/projects/${id}/development-plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listDevelopmentPlans: (token: string, id: string) =>
    request<DevelopmentPlan[]>(`/projects/${id}/development-plans`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createTransmissionPlan: (token: string, id: string) =>
    request<TransmissionPlan>(`/projects/${id}/transmission-plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listTransmissionPlans: (token: string, id: string) =>
    request<TransmissionPlan[]>(`/projects/${id}/transmission-plans`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createMemory: (
    token: string,
    projectId: string | undefined,
    category: MemoryCategory,
    content: string,
    tags: string[] = [],
  ) =>
    request<Memory>('/memory', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ projectId, category, content, tags }),
    }),

  listMemories: (
    token: string,
    projectId?: string,
    filters: { query?: string; category?: MemoryCategory; tags?: string[] } = {},
  ) => {
    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (filters.query) params.set('q', filters.query);
    if (filters.category) params.set('category', filters.category);
    if (filters.tags?.length) params.set('tags', filters.tags.join(','));
    const query = params.toString();
    return request<Memory[]>(`/memory${query ? `?${query}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  listMemoryTags: (token: string, projectId: string) =>
    request<string[]>(`/memory/tags?projectId=${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  forgetMemory: (token: string, id: string) =>
    request<void>(`/memory/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getMemorySummary: (token: string, projectId: string) =>
    request<{ summary: string }>(`/memory/summary?projectId=${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  recallMemories: (token: string, projectId: string) =>
    request<Memory[]>(`/memory/recall/${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  chatHistory: (token: string) =>
    request<ChatMessage[]>('/chat/messages', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  assistantBriefing: (token: string) =>
    request<AssistantBriefing | null>('/chat/briefing', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  /**
   * `confirmation` : seulement depuis le bouton « Confirmer — N crédits ».
   * C'est elle — pas le texte — qui lance une étape payante proposée par IGINI
   * (le serveur la compare au marqueur du message précédent).
   */
  sendChatMessage: (
    token: string,
    content: string,
    confirmation?: { outil: string; projectId: string; credits: number },
    projectId?: string,
  ) =>
    request<ChatMessage>('/chat/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content, ...(projectId ? { projectId } : {}), ...(confirmation ? { confirmation } : {}) }),
    }),

  createConcept: (token: string, projectId: string, name: string, description?: string) =>
    request<Concept>('/knowledge/concepts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ projectId, name, description: description || undefined }),
    }),

  listConcepts: (token: string, projectId: string) =>
    request<Concept[]>(`/knowledge/concepts?projectId=${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  linkConcepts: (token: string, fromConceptId: string, toConceptId: string, relationType: string) =>
    request<ConceptLink>(`/knowledge/concepts/${fromConceptId}/links`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ toConceptId, relationType }),
    }),

  getConceptGraph: (token: string, projectId: string) =>
    request<ConceptGraph>(`/knowledge/graph?projectId=${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getConceptNeighbourhood: (token: string, conceptId: string) =>
    request<ConceptNeighbourhood>(`/knowledge/concepts/${conceptId}/neighbourhood`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createTask: (token: string, projectId: string, title: string) =>
    request<Task>(`/projects/${projectId}/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title }),
    }),

  listTasks: (token: string, projectId: string) =>
    request<Task[]>(`/projects/${projectId}/tasks`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  updateTaskStatus: (token: string, taskId: string, status: TaskStatus) =>
    request<Task>(`/tasks/${taskId}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status }),
    }),

  updateTaskNote: (token: string, taskId: string, note: string) =>
    request<Task>(`/tasks/${taskId}/note`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ note }),
    }),

  runTask: (token: string, projectId: string, taskId: string) =>
    request<Task>(`/projects/${projectId}/tasks/${taskId}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  validateTask: (token: string, projectId: string, taskId: string) =>
    request<Task>(`/projects/${projectId}/tasks/${taskId}/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  refuseTask: (token: string, projectId: string, taskId: string, reason?: string) =>
    request<Task>(`/projects/${projectId}/tasks/${taskId}/refuse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason }),
    }),

  runCompliance: (token: string, projectId: string, requirementId: string) =>
    request<ComplianceAiRun>(`/projects/${projectId}/compliance/${requirementId}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  validateCompliance: (token: string, projectId: string, requirementId: string) =>
    request<ComplianceAiRun>(`/projects/${projectId}/compliance/${requirementId}/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  refuseCompliance: (token: string, projectId: string, requirementId: string, reason?: string) =>
    request<ComplianceAiRun>(`/projects/${projectId}/compliance/${requirementId}/refuse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason }),
    }),

  getScoreCard: (token: string, projectId: string) =>
    request<ScoreCard>(`/projects/${projectId}/scores`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getScoreHistory: (token: string, projectId: string) =>
    request<ScoreSnapshot[]>(`/projects/${projectId}/scores/historique`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // Le secteur DU PROJET — pas celui du profil, qui dit où la personne a
  // déjà travaillé. Les deux ne sont pas interchangeables : venir du
  // logiciel et ouvrir une friterie est une situation ordinaire.
  updateProjectSector: (token: string, id: string, sector: string | null) =>
    request<Project>(`/projects/${id}/secteur`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sector }),
    }),

  updateProjectVisibility: (token: string, id: string, isPublic: boolean) =>
    request<Project>(`/projects/${id}/visibility`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ isPublic }),
    }),

  listCollaborators: (token: string, id: string) =>
    request<Collaborator[]>(`/projects/${id}/collaborators`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  addCollaborator: (token: string, id: string, email: string, role: RoleEquipe = 'observateur') =>
    request<Collaborator>(`/projects/${id}/collaborators`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ email, role }),
    }),

  changerRoleCollaborateur: (token: string, id: string, collaboratorUserId: string, role: RoleEquipe) =>
    request<void>(`/projects/${id}/collaborators/${collaboratorUserId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ role }),
    }),

  /** Le rôle et les capacités de la personne connectée sur ce projet. */
  getMonAcces: (token: string, id: string) =>
    request<MonAcces>(`/projects/${id}/mon-acces`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  removeCollaborator: async (token: string, id: string, collaboratorUserId: string) => {
    await request<void>(`/projects/${id}/collaborators/${collaboratorUserId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  listPublicProjects: (token: string) =>
    request<PublicProject[]>('/community/projects', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getPublicProject: (token: string, id: string) =>
    request<PublicProject>(`/community/projects/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listCommunityComments: (token: string, id: string) =>
    request<CommunityComment[]>(`/community/projects/${id}/comments`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  addCommunityComment: (token: string, id: string, content: string) =>
    request<CommunityComment>(`/community/projects/${id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content }),
    }),

  // Sans paramètre `country` : le serveur lit le pays déclaré au profil.
  // Le forcer à FR ici rendait le champ « Pays d'activité » décoratif.
  // Le moteur existait, testé, avec sa route — et aucun écran ne l appelait.
  // ── LES CRÉDITS IGINI ────────────────────────────────────────────────────
  // Plus d'abonnement à choisir (`POST /offres/changer` a disparu le
  // 2026-10-25) : tous les outils sont gratuits, seules les actions IGINI se
  // paient, en crédits.

  /** Le barème — public, sans jeton : la page d'accueil le lit aussi. */
  getBaremeCredits: () => request<BaremeCredits>('/credits/bareme'),

  /**
   * Le compteur de projets de l'accueil — public. `null` sous 50 projets :
   * l'accueil n'affiche alors rien (voir backend/src/vitrine).
   */
  getCompteurProjets: () => request<{ projets: number | null }>('/vitrine/compteur'),

  /** Mon solde, le barème et mes 100 derniers mouvements. */
  getCredits: (token: string) =>
    request<VueCredits>('/credits', { headers: { Authorization: `Bearer ${token}` } }),

  /** Administrateurs : les comptes et leur solde, paginés, filtrés sur l'adresse. */
  getComptesCredits: (
    token: string,
    options: { page?: number; parPage?: number; recherche?: string } = {},
  ) => {
    const query = new URLSearchParams();
    if (options.page !== undefined) query.set('page', String(options.page));
    if (options.parPage !== undefined) query.set('parPage', String(options.parPage));
    if (options.recherche?.trim()) query.set('recherche', options.recherche.trim());
    const suffixe = query.toString();
    return request<PageComptesCredits>(
      `/admin/credits${suffixe ? `?${suffixe}` : ''}`,
      { headers: { Authorization: `Bearer ${token}` } },
      // Les adresses de tous les comptes : jamais recopiées dans le
      // stockage du navigateur de l'administrateur.
      { skipOfflineCache: true },
    );
  },

  /** Administrateurs : ajoute (positif) ou retire (négatif) des crédits, motif obligatoire. */
  ajusterCredits: (token: string, userId: string, credits: number, motif: string) =>
    request<{ id: string; solde: number }>(`/admin/credits/${encodeURIComponent(userId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ credits, motif }),
    }),

  // ── LA COMPTABILITE ──────────────────────────────────────────────────────
  listLedgerAccounts: (token: string) =>
    request<LedgerAccount[]>('/comptabilite/comptes', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  openLedgerAccount: (token: string, compte: { code: string; label: string; kind: string }) =>
    request<LedgerAccount>('/comptabilite/comptes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(compte),
    }),

  listLedgerEntries: (token: string) =>
    request<LedgerEntry[]>('/comptabilite/ecritures', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordLedgerEntry: (
    token: string,
    ecriture: {
      occurredOn: string;
      label: string;
      reference?: string;
      lines: Array<{ accountId: string; debitCents: number; creditCents: number }>;
    },
  ) =>
    request<LedgerEntry>('/comptabilite/ecritures', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(ecriture),
    }),

  getTrialBalance: (token: string) =>
    request<TrialBalance>('/comptabilite/balance', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── BOUTIQUE EN LIGNE ────────────────────────────────────────────────────
  getBoutiqueEnLigneEtat: (token: string, projectId: string) =>
    request<BoutiqueEnLigneEtat>(`/projects/${projectId}/boutique-en-ligne`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  demarrerConnexionBoutique: (token: string, projectId: string, shopDomain: string) =>
    request<{ url: string }>(`/projects/${projectId}/boutique-en-ligne/connexion`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ shopDomain }),
    }),

  finaliserConnexionBoutique: (
    token: string,
    projectId: string,
    donnees: { code: string; shop: string; state: string; hmac: string },
  ) =>
    request<void>(`/projects/${projectId}/boutique-en-ligne/finaliser`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(donnees),
    }),

  deconnecterBoutique: (token: string, projectId: string) =>
    request<void>(`/projects/${projectId}/boutique-en-ligne/deconnexion`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  declarerForfaitBoutique: (token: string, projectId: string, forfait: string, prixCentimes: number) =>
    request<void>(`/projects/${projectId}/boutique-en-ligne/forfait`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ forfait, prixCentimes }),
    }),

  listerProduitsBoutique: (token: string, projectId: string) =>
    request<ShopifyProduct[]>(`/projects/${projectId}/boutique-en-ligne/produits`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  creerProduitBoutique: (token: string, projectId: string, titre: string, description?: string) =>
    request<ShopifyProduct>(`/projects/${projectId}/boutique-en-ligne/produits`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ titre, description }),
    }),

  listerCommandesBoutique: (token: string, projectId: string) =>
    request<ShopifyOrder[]>(`/projects/${projectId}/boutique-en-ligne/commandes`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── LA BANQUE ────────────────────────────────────────────────────────────
  listBankAccounts: (token: string) =>
    request<BankAccount[]>('/banque/comptes', { headers: { Authorization: `Bearer ${token}` } }),

  declareBankAccount: (
    token: string,
    compte: { label: string; kind: string; ibanLast4?: string },
  ) =>
    request<BankAccount>('/banque/comptes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(compte),
    }),

  listBankTransactions: (token: string, accountId: string) =>
    request<BankTransaction[]>(`/banque/comptes/${accountId}/mouvements`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getBankBalance: (token: string, accountId: string) =>
    request<BankBalance>(`/banque/comptes/${accountId}/solde`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // Rattache un mouvement bancaire a l ecriture qui le constate. Le
  // moteur constitutionnel refuse un rapprochement entre deux
  // proprietaires differents : la verification n est pas ici.
  reconcileBankTransaction: (token: string, transactionId: string, entryId: string) =>
    request<BankTransaction>(`/banque/mouvements/${transactionId}/rapprochement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ entryId }),
    }),

  importBankTransaction: (
    token: string,
    accountId: string,
    mouvement: { amountCents: number; occurredOn: string; label: string; externalRef?: string },
  ) =>
    request<BankTransaction>(`/banque/comptes/${accountId}/mouvements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(mouvement),
    }),

  getProjectFinanceAudit: (token: string, projectId: string) =>
    request<FinanceAudit>(`/projects/${projectId}/audit-financier`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getProjectCompliance: (token: string, projectId: string) =>
    request<ComplianceChecklist>(`/projects/${projectId}/compliance`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  markComplianceChecked: async (token: string, projectId: string, requirementId: string) => {
    await request<void>(`/projects/${projectId}/compliance/${requirementId}/check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  unmarkComplianceChecked: async (token: string, projectId: string, requirementId: string) => {
    await request<void>(`/projects/${projectId}/compliance/${requirementId}/check`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  runAutomation: (token: string, projectId: string) =>
    request<AutomationRunResult>(`/projects/${projectId}/automation/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listAutomationRuns: (token: string, projectId: string) =>
    request<AutomationRun[]>(`/projects/${projectId}/automation/runs`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  searchConcepts: (
    token: string,
    projectId: string,
    filters: { query?: string; category?: string } = {},
  ) => {
    const params = new URLSearchParams({ projectId });
    if (filters.query) params.set('q', filters.query);
    if (filters.category) params.set('category', filters.category);
    return request<Concept[]>(`/knowledge/concepts/search?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  listConceptCategories: (token: string, projectId: string) =>
    request<string[]>(`/knowledge/categories?projectId=${projectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  findConceptPath: (token: string, fromId: string, toId: string) =>
    request<ConceptPath>(`/knowledge/path?from=${fromId}&to=${toId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  deleteConcept: (token: string, conceptId: string) =>
    request<void>(`/knowledge/concepts/${conceptId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  unlinkConcepts: (token: string, linkId: string) =>
    request<void>(`/knowledge/links/${linkId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listFinancingRounds: (token: string, projectId: string) =>
    request<{ rounds: FinancingRound[]; totalCents: number }>(
      `/projects/${projectId}/financing/rounds`,
      { headers: { Authorization: `Bearer ${token}` } },
    ),

  recordFinancingRound: (
    token: string,
    projectId: string,
    round: { source: FinancingSource; amountCents: number; occurredAt: string; note?: string },
  ) =>
    request<FinancingRound>(`/projects/${projectId}/financing/rounds`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(round),
    }),

  deleteFinancingRound: (token: string, roundId: string) =>
    request<void>(`/financing/rounds/${roundId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getParticipation: (token: string, projectId: string) =>
    request<ParticipationView>(`/projects/${projectId}/participation`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createParticipationAgreement: (
    token: string,
    projectId: string,
    agreement: {
      founderName: string;
      effectiveOn: string;
      founderBasisPoints?: number;
      ignituxBasisPoints?: number;
      dividendRightBasisPoints?: number;
      ecosystemOffre?: string;
    },
  ) =>
    request<{ id: string }>(`/projects/${projectId}/participation/agreement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(agreement),
    }),

  addParticipationMilestone: (
    token: string,
    projectId: string,
    milestone: { label?: string; targetIgnituxBasisPoints: number; conditions?: string[] },
  ) =>
    request<{ id: string }>(`/projects/${projectId}/participation/milestones`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(milestone),
    }),

  validateParticipationMilestone: (token: string, milestoneId: string, note?: string) =>
    request<{ id: string }>(`/participation/milestones/${milestoneId}/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(note ? { note } : {}),
    }),

  executeParticipationMilestone: (token: string, milestoneId: string, effectiveOn: string) =>
    request<{ id: string }>(`/participation/milestones/${milestoneId}/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ effectiveOn }),
    }),

  acknowledgeParticipationMilestone: (token: string, milestoneId: string) =>
    request<{ id: string }>(`/participation/milestones/${milestoneId}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordParticipationDividend: (
    token: string,
    projectId: string,
    dividend: { distributedCents: number; occurredOn: string; note?: string },
  ) =>
    request<{ id: string }>(`/projects/${projectId}/participation/dividends`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(dividend),
    }),

  settleParticipationDividendRight: (token: string, entryId: string, settledOn: string) =>
    request<{ id: string }>(`/participation/dividend-rights/${entryId}/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ settledOn }),
    }),

  getCapTable: (token: string, projectId: string) =>
    request<CapTable>(`/projects/${projectId}/financing/cap-table`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  addEquityHolder: (token: string, projectId: string, name: string, isFounder: boolean) =>
    request<{ id: string; name: string }>(`/projects/${projectId}/financing/holders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, isFounder }),
    }),

  removeHolder: (token: string, holderId: string) =>
    request<void>(`/financing/holders/${holderId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordEquityChange: (
    token: string,
    holderId: string,
    change: { shareBasisPoints: number; reason: string; occurredAt: string },
  ) =>
    request<{ id: string }>(`/financing/holders/${holderId}/equity-events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(change),
    }),

  listEquityEvents: (token: string, projectId: string) =>
    request<EquityEvent[]>(`/projects/${projectId}/financing/equity-events`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listDividends: (token: string, projectId: string) =>
    request<{ dividends: DividendDistribution[]; totalCents: number }>(
      `/projects/${projectId}/financing/dividends`,
      { headers: { Authorization: `Bearer ${token}` } },
    ),

  recordDividend: (
    token: string,
    holderId: string,
    dividend: { amountCents: number; occurredAt: string; note?: string },
  ) =>
    request<DividendDistribution>(`/financing/holders/${holderId}/dividends`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(dividend),
    }),

  getBillingLegalNotice: (token: string) =>
    request<BillingLegalNotice>('/billing/legal-notice', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listBillingDocuments: (token: string, filters: { type?: BillingType; status?: BillingStatus } = {}) => {
    const params = new URLSearchParams();
    if (filters.type) params.set('type', filters.type);
    if (filters.status) params.set('status', filters.status);
    const suffix = params.toString();
    return request<BillingList>(`/billing/documents${suffix ? `?${suffix}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  exportBillingCsv: (token: string) => requestCsv('/billing/documents/export', token),

  createBillingDocument: (
    token: string,
    document: {
      type: BillingType;
      clientName: string;
      clientDetails?: string;
      notes?: string;
      correctsId?: string;
      lines: Array<{
        label: string;
        quantityMilli: number;
        unitPriceCents: number;
        vatRateBasisPoints?: number;
      }>;
    },
  ) =>
    request<BillingDocument>('/billing/documents', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(document),
    }),

  changeBillingStatus: (token: string, id: string, status: BillingStatus) =>
    request<BillingDocument>(`/billing/documents/${id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status }),
    }),

  deleteBillingDraft: (token: string, id: string) =>
    request<void>(`/billing/documents/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  updateBillingDraft: (
    token: string,
    id: string,
    patch: {
      clientName?: string;
      clientDetails?: string;
      notes?: string;
      dueAt?: string;
      lines?: Array<{
        label: string;
        quantityMilli: number;
        unitPriceCents: number;
        vatRateBasisPoints?: number;
      }>;
    },
  ) =>
    request<BillingDocument>(`/billing/documents/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(patch),
    }),

  addBillingPayment: (
    token: string,
    id: string,
    amountCents: number,
    method: BillingMethod,
  ) =>
    request<BillingPayment>(`/billing/documents/${id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ amountCents, method }),
    }),

  listCrmCompanies: (token: string) =>
    request<CrmCompany[]>('/crm/companies', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createCrmCompany: (
    token: string,
    company: { name: string; sector?: string; website?: string; notes?: string },
  ) =>
    request<CrmCompany>('/crm/companies', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(company),
    }),

  updateCrmCompany: (
    token: string,
    id: string,
    data: { name: string; sector?: string; website?: string; notes?: string },
  ) =>
    request<CrmCompany>(`/crm/companies/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteCrmCompany: (token: string, id: string) =>
    request<void>(`/crm/companies/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  createCrmContact: (
    token: string,
    contact: {
      firstName: string;
      lastName: string;
      email?: string;
      phone?: string;
      role?: string;
      kind?: CrmKind;
      stage?: CrmStage;
      companyId?: string;
      projectId?: string;
    },
  ) =>
    request<CrmContact>('/crm/contacts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(contact),
    }),

  listCrmContacts: (
    token: string,
    filters: { query?: string; stage?: CrmStage; kind?: CrmKind; projectId?: string } = {},
  ) => {
    const params = new URLSearchParams();
    if (filters.query) params.set('q', filters.query);
    if (filters.stage) params.set('stage', filters.stage);
    if (filters.kind) params.set('kind', filters.kind);
    if (filters.projectId) params.set('projectId', filters.projectId);
    const suffix = params.toString();
    return request<CrmContact[]>(`/crm/contacts${suffix ? `?${suffix}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  getCrmContact: (token: string, id: string) =>
    request<CrmContact>(`/crm/contacts/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  updateCrmContact: (token: string, id: string, data: { stage?: CrmStage; kind?: CrmKind }) =>
    request<CrmContact>(`/crm/contacts/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteCrmContact: (token: string, id: string) =>
    request<void>(`/crm/contacts/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  getCrmPipeline: (token: string, projectId?: string) =>
    request<CrmPipeline>(`/crm/pipeline${projectId ? `?projectId=${projectId}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  logCrmInteraction: (
    token: string,
    contactId: string,
    channel: CrmChannel,
    summary: string,
    occurredAt?: string,
  ) =>
    request<CrmInteraction>(`/crm/contacts/${contactId}/interactions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ channel, summary, occurredAt }),
    }),

  listStockItems: (token: string) =>
    request<StockItem[]>('/stocks', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createStockItem: (
    token: string,
    item: { name: string; unit?: StockUnit; alertBelow?: number; projectId?: string },
  ) =>
    request<StockItem>('/stocks', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(item),
    }),

  updateStockItem: (
    token: string,
    id: string,
    data: { name?: string; unit?: StockUnit; alertBelow?: number; projectId?: string },
  ) =>
    request<StockItem>(`/stocks/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteStockItem: (token: string, id: string) =>
    request<void>(`/stocks/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordStockMovement: (
    token: string,
    itemId: string,
    movement: { quantity: number; reason?: string; occurredOn?: string },
  ) =>
    request<StockItem>(`/stocks/${itemId}/mouvements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(movement),
    }),

  listStockMovements: (token: string, itemId: string) =>
    request<StockMovement[]>(`/stocks/${itemId}/mouvements`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listAgenda: (token: string, range?: { depuis?: string; jusqua?: string }) => {
    const params = new URLSearchParams();
    if (range?.depuis) params.set('depuis', range.depuis);
    if (range?.jusqua) params.set('jusqua', range.jusqua);
    const suffix = params.toString();
    return request<AgendaItem[]>(`/agenda${suffix ? `?${suffix}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  createAgendaEvent: (
    token: string,
    event: { title: string; occurredAt: string; location?: string; note?: string; projectId?: string; contactId?: string },
  ) =>
    request<AgendaEvent>('/agenda', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(event),
    }),

  updateAgendaEvent: (
    token: string,
    id: string,
    data: { title?: string; occurredAt?: string; location?: string; note?: string; projectId?: string; contactId?: string },
  ) =>
    request<AgendaEvent>(`/agenda/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteAgendaEvent: (token: string, id: string) =>
    request<void>(`/agenda/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listCaisseJournees: (token: string) =>
    request<CashRegisterEntry[]>('/caisse/journees', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordCaisseJournee: (
    token: string,
    journee: { occurredOn: string; cashCents: number; cardCents: number; vatCents: number; note?: string },
  ) =>
    request<CashRegisterEntry>('/caisse/journees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(journee),
    }),

  listProperties: (token: string) =>
    request<RealEstateProperty[]>('/immobilier', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createProperty: (token: string, property: { label: string; address?: string; projectId?: string }) =>
    request<RealEstateProperty>('/immobilier', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(property),
    }),

  updateProperty: (
    token: string,
    id: string,
    data: { label?: string; address?: string; projectId?: string },
  ) =>
    request<RealEstateProperty>(`/immobilier/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteProperty: (token: string, id: string) =>
    request<void>(`/immobilier/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordPropertyMovement: (
    token: string,
    propertyId: string,
    movement: { amountCents: number; reason?: string; occurredOn?: string },
  ) =>
    request<RealEstateProperty>(`/immobilier/${propertyId}/mouvements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(movement),
    }),

  listPropertyMovements: (token: string, propertyId: string) =>
    request<RealEstateMovement[]>(`/immobilier/${propertyId}/mouvements`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listVehicles: (token: string) =>
    request<FleetVehicle[]>('/vehicules', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createVehicle: (token: string, vehicle: { label: string; plate?: string }) =>
    request<FleetVehicle>('/vehicules', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(vehicle),
    }),

  updateVehicle: (token: string, id: string, data: { label?: string; plate?: string }) =>
    request<FleetVehicle>(`/vehicules/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteVehicle: (token: string, id: string) =>
    request<void>(`/vehicules/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordVehicleEntry: (
    token: string,
    vehicleId: string,
    entry: { costCents: number; odometerKm?: number; reason?: string; occurredOn?: string },
  ) =>
    request<FleetEntry>(`/vehicules/${vehicleId}/entretien`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(entry),
    }),

  listVehicleEntries: (token: string, vehicleId: string) =>
    request<FleetEntries>(`/vehicules/${vehicleId}/entretien`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  suggestSocialCaption: (token: string, platform: 'instagram' | 'tiktok', brief: string) =>
    request<{ caption: string }>('/reseaux-sociaux/suggestion', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ platform, brief }),
    }),

  getSocialAccess: (token: string) =>
    request<SocialAccess>('/reseaux-sociaux/acces', { headers: { Authorization: `Bearer ${token}` } }),

  listSocialAccounts: (token: string) =>
    request<SocialAccount[]>('/reseaux-sociaux/comptes', { headers: { Authorization: `Bearer ${token}` } }),

  startSocialConnection: (token: string, platform: 'instagram' | 'tiktok') =>
    request<{ url: string }>(`/reseaux-sociaux/oauth/${platform}/demarrer`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    }),

  disconnectSocialAccount: (token: string, platform: 'instagram' | 'tiktok') =>
    request<void>(`/reseaux-sociaux/comptes/${platform}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    }),

  getTikTokPrivacyOptions: (token: string) =>
    request<{ privacyLevels: string[]; creatorNickname: string; commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxVideoPostDurationSec: number | null }>('/reseaux-sociaux/tiktok/options', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listSocialPosts: (token: string) =>
    request<SocialPost[]>('/reseaux-sociaux/publications', { headers: { Authorization: `Bearer ${token}` } }),

  createSocialPost: (token: string, post: { platform: 'instagram' | 'tiktok'; caption: string; mediaUrl: string; mediaType: 'image' | 'video'; privacyLevel?: string; allowComments?: boolean; allowDuet?: boolean; allowStitch?: boolean; brandOrganic?: boolean; brandContent?: boolean; mediaDurationSeconds?: number }) =>
    request<SocialPost>('/reseaux-sociaux/publications', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(post),
    }),

  publishSocialPost: (token: string, id: string, musicConsent = false) =>
    request<SocialPost>(`/reseaux-sociaux/publications/${id}/publier`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ musicConsent }),
    }),

  refreshSocialPostStatus: (token: string, id: string) =>
    request<SocialPost>(`/reseaux-sociaux/publications/${id}/statut`, { headers: { Authorization: `Bearer ${token}` } }),

  deleteSocialPost: (token: string, id: string) =>
    request<void>(`/reseaux-sociaux/publications/${id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    }),

  listCampaigns: (token: string) =>
    request<AdCampaign[]>('/publicite', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createCampaign: (token: string, campaign: { label: string; channel?: string }) =>
    request<AdCampaign>('/publicite', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(campaign),
    }),

  updateCampaign: (token: string, id: string, data: { label?: string; channel?: string }) =>
    request<AdCampaign>(`/publicite/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }),

  deleteCampaign: (token: string, id: string) =>
    request<void>(`/publicite/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  recordCampaignEntry: (
    token: string,
    campaignId: string,
    entry: { spentCents: number; leads?: number; note?: string; occurredOn?: string },
  ) =>
    request<AdCampaignEntry>(`/publicite/${campaignId}/entrees`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(entry),
    }),

  listCampaignEntries: (token: string, campaignId: string) =>
    request<AdCampaignEntries>(`/publicite/${campaignId}/entrees`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listWorkflowTemplates: (token: string) =>
    request<WorkflowTemplate[]>('/workflows/templates', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listWorkflows: (token: string, projectId: string) =>
    request<WorkflowDefinition[]>(`/projects/${projectId}/workflows`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  createWorkflowFromTemplate: (token: string, projectId: string, slug: string) =>
    request<WorkflowDefinition>(`/projects/${projectId}/workflows/from-template`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ slug }),
    }),

  deleteWorkflow: (token: string, workflowId: string) =>
    request<void>(`/workflows/${workflowId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }),

  startWorkflowRun: (token: string, workflowId: string) =>
    request<WorkflowAdvanceResult>(`/workflows/${workflowId}/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  advanceWorkflowRun: (token: string, runId: string) =>
    request<WorkflowAdvanceResult>(`/workflow-runs/${runId}/advance`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  confirmWorkflowStep: (token: string, runId: string, position: number) =>
    request<WorkflowAdvanceResult>(`/workflow-runs/${runId}/steps/${position}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  listWorkflowEvents: (token: string, runId: string) =>
    request<WorkflowEvent[]>(`/workflow-runs/${runId}/events`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // Le préambule, les articles et les règles sont publics côté serveur : une
  // personne qui hésite à s'inscrire doit pouvoir lire le texte qui l'engagera.
  // Le jeton reste accepté quand il existe, mais il n'est jamais exigé.
  getConstitutionPreamble: (token: string | null) =>
    request<{ version: string; preamble: string }>('/constitution/preamble', {
      headers: enTeteFacultatif(token),
    }),

  listConstitutionArticles: (token: string | null) =>
    request<ConstitutionArticle[]>('/constitution/articles', {
      headers: enTeteFacultatif(token),
    }),

  listConstitutionRules: (token: string | null) =>
    request<ConstitutionRule[]>('/constitution/rules', {
      headers: enTeteFacultatif(token),
    }),

  getConstitutionAudit: (token: string) =>
    request<ConstitutionAuditEntry[]>('/constitution/audit', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listConstitutionViolations: (token: string) =>
    request<ConstitutionViolation[]>('/constitution/violations', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listMarketplaceProfiles: (token: string, role?: MarketplaceRole) =>
    request<MarketplaceProfile[]>(`/marketplace/profiles${role ? `?role=${role}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getOwnMarketplaceProfile: (token: string) =>
    request<MarketplaceProfile | null>('/marketplace/profile', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  upsertMarketplaceProfile: (
    token: string,
    role: MarketplaceRole,
    headline: string,
    bio: string,
    expertise: string[],
  ) =>
    request<MarketplaceProfile>('/marketplace/profile', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ role, headline, bio: bio || undefined, expertise }),
    }),

  removeOwnMarketplaceProfile: async (token: string) => {
    await request<void>('/marketplace/profile', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  contactMarketplaceProfile: (token: string, profileId: string, message: string) =>
    request<MarketplaceContact>(`/marketplace/profiles/${profileId}/contact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message }),
    }),

  listReceivedMarketplaceContacts: (token: string) =>
    request<MarketplaceContact[]>('/marketplace/contacts', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── RÔLES ET ESPACES ──────────────────────────────────────────────────────
  // Le catalogue est public : savoir ce qu'on peut devenir dans Ignitux ne
  // demande pas de compte.
  getRoleCatalogue: () => request<{ roles: RoleDefinition[]; notice: string }>('/roles'),

  getMyRoles: (token: string) =>
    request<MyRoles>('/roles/moi', { headers: { Authorization: `Bearer ${token}` } }),

  setMyRoles: (token: string, roles: string[]) =>
    request<MyRoles>('/roles/moi', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ roles }),
    }),

  setActiveRole: (token: string, role: string) =>
    request<MyRoles>('/roles/moi/actif', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ role }),
    }),

  getEntrepreneurSpace: (token: string) =>
    request<EntrepreneurSpace>('/espaces/entrepreneur', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getMyApplications: (token: string) =>
    request<Lanceur>('/me/applications', { headers: { Authorization: `Bearer ${token}` } }),

  setChoixApplication: (token: string, id: string, choix: ChoixBureau) =>
    request<Lanceur>(`/me/applications/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ choix }),
    }),

  getInvestorSpace: (token: string) =>
    request<InvestorSpace>('/espaces/investisseur', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── FINANCEMENT D'UN PROJET, CÔTÉ PORTEUR ─────────────────────────────────
  getProjectFinancing: (token: string, projectId: string) =>
    request<ProjectFinancingRegister>(`/projects/${projectId}/financement`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  openProjectFinancing: (
    token: string,
    input: { projectId: string; openedOn: string; targetCents?: number; note?: string },
  ) =>
    request<FinancedProject>('/projets-finances', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),

  recordParticipation: (
    token: string,
    financedProjectId: string,
    input: {
      investorId: string;
      investedCents: number;
      occurredOn: string;
      shareBasisPointsGranted?: number;
      equityHolderId?: string;
      note?: string;
    },
  ) =>
    request<ParticipationRow>(`/projets-finances/${financedProjectId}/participations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),

  recordRepayment: (
    token: string,
    financedProjectId: string,
    input: { amountCents: number; occurredOn: string; reference?: string; note?: string },
  ) =>
    request<unknown>(`/projets-finances/${financedProjectId}/remboursements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),

  recordInvestorDividend: (
    token: string,
    financedProjectId: string,
    input: {
      amountCents: number;
      occurredOn: string;
      reference?: string;
      note?: string;
    },
  ) =>
    request<unknown>(`/projets-finances/${financedProjectId}/dividendes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),

  /** La seule façon d'annuler quoi que ce soit : le mouvement d'origine reste, une correction s'ajoute. */
  correctInvestorMovement: (
    token: string,
    movementId: string,
    input: { amountCents: number; occurredOn: string; note: string },
  ) =>
    request<InvestorMovement>(`/mouvements-investisseurs/${movementId}/correction`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),

  // ── CÔTÉ INVESTISSEUR ─────────────────────────────────────────────────────
  registerAsInvestor: (token: string, displayName: string, kind = 'personne') =>
    request<InvestorRow>('/investisseurs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ displayName, kind }),
    }),

  getMyPortfolio: (token: string) =>
    request<InvestorPortfolio>('/investisseurs/moi/portefeuille', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  listMyParticipations: (token: string) =>
    request<ParticipationRow[]>('/investisseurs/moi/participations', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getMyProjectHistory: (token: string, financedProjectId: string) =>
    request<{
      financedProjectId: string;
      movements: InvestorMovement[];
      totals: ProjectFinancingRegister['totals'];
    }>(`/investisseurs/moi/projets/${financedProjectId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── CONSOMMATION IA ───────────────────────────────────────────────────────
  getAiUsageMonth: (token: string) =>
    request<AiUsageMonth>('/igini/usage/mois-en-cours', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  getAiUsageHistory: (token: string) =>
    request<AiUsageHistory>('/igini/usage/historique', {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── UN DOCUMENT DE FACTURATION, POUR L'IMPRIMER ───────────────────────────
  getBillingDocument: (token: string, id: string) =>
    request<BillingDocument>(`/billing/documents/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── LE PARCOURS ───────────────────────────────────────────────────────────
  // Une seule route : la règle de déblocage ne doit exister qu'à un endroit.
  // Recopiée côté écran, elle finirait par diverger du serveur — et c'est
  // alors l'écran qui déciderait de la méthode Ignitux.
  getProjectJourney: (token: string, projectId: string) =>
    request<JourneyView>(`/projects/${projectId}/parcours`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // Une requete pour tous les projets : interroger /parcours une fois par
  // projet ferait N appels pour une page d accueil.
  getMyProjectsJourney: (token: string) =>
    request<ProjectJourneySummary[]>(`/parcours/mes-projets`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── LE PROFIL ─────────────────────────────────────────────────────────────
  getProfile: (token: string) =>
    request<ProfileView>('/profil', { headers: { Authorization: `Bearer ${token}` } }),

  saveProfile: (token: string, values: ProfileValues) =>
    request<ProfileView>('/profil', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ values }),
    }),

  /**
   * Ce qu'il est utile de demander ICI, et pas encore répondu.
   *
   * C'est la route qui porte le principe : un écran ne déroule pas un
   * formulaire complet, il demande au serveur les deux ou trois questions
   * qui ont un sens à cet endroit du parcours.
   */
  getCv: (token: string) =>
    request<Cv>('/profil/cv', { headers: { Authorization: `Bearer ${token}` } }),

  saveCv: (token: string, cv: Cv) =>
    request<Cv>('/profil/cv', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(cv),
    }),

  getQuestionnaire: (token: string, projectId: string) =>
    request<Questionnaire>(`/projects/${projectId}/questionnaire`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  saveQuestionnaire: (
    token: string,
    projectId: string,
    reponses: Record<string, string | string[] | null>,
    termine = false,
  ) =>
    request<Questionnaire>(`/projects/${projectId}/questionnaire`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reponses, ...(termine ? { termine: true } : {}) }),
    }),

  /** Une seule fois par projet ; un échec n'est pas bloquant. */
  prepareIginiQuestions: (token: string, projectId: string) =>
    request<Questionnaire>(`/projects/${projectId}/questionnaire/questions-igini`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }),

  answerIginiQuestions: (
    token: string,
    projectId: string,
    reponses: Array<{ id: string; reponse: string | null }>,
  ) =>
    request<Questionnaire>(`/projects/${projectId}/questionnaire/questions-igini`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reponses }),
    }),

  getProfileFieldsToAsk: (token: string, moment: ProfileMoment) =>
    request<ProfileField[]>(`/profil/a-demander/${moment}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),

  // ── IDENTITÉ ──────────────────────────────────────────────────────────────
  soumettreDocumentIdentite(
    token: string,
    documentType: 'carte_identite' | 'passeport' | 'titre_sejour',
    front: File,
    back: File | null,
  ) {
    const form = new FormData();
    form.append('documentType', documentType);
    form.append('front', front);
    if (back) form.append('back', back);
    return requestMultipart<IdentityVerification>('/identite/verifications', token, form);
  },

  // Ni la liste de ses vérifications ni la file de revue ne vont dans le
  // cache hors ligne : ce sont des données d'identité (et, pour la file, celles
  // de tiers), qui n'ont rien à faire en clair dans le stockage du navigateur.
  getMesVerifications(token: string) {
    return request<IdentityVerification[]>(
      '/identite/verifications',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    );
  },

  getVerificationsEnAttente(token: string) {
    return request<VerificationEnAttente[]>(
      '/identite/verifications/en-attente',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    );
  },

  /**
   * Une face de pièce d'identité, en binaire. Une balise `<img src>` ne peut
   * pas porter l'en-tête `Authorization` : on récupère donc les octets ici,
   * et l'appelant en fait une URL `blob:` (voir `identite/revue/document-apercu.tsx`).
   * Jamais mis en cache (le serveur répond `Cache-Control: no-store`).
   */
  async getDocumentVerification(token: string, id: string, face: FaceDocument): Promise<Blob> {
    const res = await fetch(`${API_URL}/identite/verifications/${id}/document/${face}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const message =
        body && typeof body.message === 'string' ? body.message : 'Document indisponible.';
      throw new ApiError(message, res.status);
    }
    return res.blob();
  },

  /**
   * `signatureSuspendue` : le serveur refuse pour l'instant de créer ou de
   * signer un mandat (backend/src/identite/mandats-suspension.ts). C'est lui
   * qui le dit ; l'interface n'a pas sa propre copie de l'interrupteur.
   */
  getTexteMandat(token: string) {
    return request<{ texte: string; signatureSuspendue: boolean }>(
      '/identite/mandats/texte',
      { headers: { Authorization: `Bearer ${token}` } },
      // Un texte engageant ne doit jamais être relu depuis une copie locale
      // périmée : sans réseau, on ne signe pas de toute façon.
      { skipOfflineCache: true },
    );
  },

  revoirVerification(token: string, id: string, decision: 'validee' | 'rejetee', motif?: string) {
    return request<IdentityVerification>(`/identite/verifications/${id}/revue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision, motif }),
    });
  },

  getMesMandats(token: string) {
    return request<Mandate[]>('/identite/mandats', {
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  creerMandat(token: string, projectId: string, purpose: string) {
    return request<Mandate>('/identite/mandats', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ projectId, purpose }),
    });
  },

  /**
   * `accepte` est typé `true` : l'appelant doit avoir réellement recueilli
   * la case de consentement — le wrapper ne l'invente pas à sa place. Le
   * serveur refuse toute autre valeur.
   */
  signerMandat(token: string, mandateId: string, nomComplet: string, accepte: true) {
    return request<Mandate>(`/identite/mandats/${mandateId}/signer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ nomComplet, accepte }),
    });
  },

  revoquerMandat(token: string, mandateId: string) {
    return request<Mandate>(`/identite/mandats/${mandateId}/revoquer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  },

  // ── Équipe : l'espace argent ──────────────────────────────────────────────

  /** Jamais servi par le cache : c'est cette liste qui confirme un accès perdu. */
  mesEspaces: (token: string) =>
    request<EspaceListe[]>('/espaces', { headers: { Authorization: `Bearer ${token}` } }, { skipOfflineCache: true }),

  /**
   * Ce que mes comptables et associés ont écrit dans MON argent (lecture
   * seule, 200 dernières lignes). Route personnelle : jamais d'`X-Espace`.
   */
  activiteDeMonEquipe: (token: string) =>
    request<ActiviteEquipe[]>('/espaces/activite', { headers: { Authorization: `Bearer ${token}` } }, { skipOfflineCache: true }),

  /**
   * Qui, parmi mes comptables et associés, a accès à MON argent, et pourquoi.
   * Route personnelle : jamais d'`X-Espace`. Jamais servie depuis le cache :
   * un accès affiché doit être l'accès réel.
   */
  accesArgent: (token: string) =>
    request<MembreAccesArgent[]>(
      '/espaces/acces-argent',
      { headers: { Authorization: `Bearer ${token}` } },
      { skipOfflineCache: true },
    ),

  /** J'active (`true`) ou je coupe (`false`) son accès à mon argent ; rend la liste relue par le serveur. */
  choisirAccesArgent: (token: string, memberId: string, acces: boolean) =>
    request<MembreAccesArgent[]>(`/espaces/acces-argent/${memberId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ acces }),
    }),
};
