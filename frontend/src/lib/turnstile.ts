/**
 * Nom du pont entre le widget Cloudflare Turnstile et React — partagé entre
 * l'attribut `data-callback` et l'assignation sur `window` pour qu'un
 * renommage reste une opération vérifiée par le compilateur plutôt qu'un
 * grep-et-prie entre une chaîne JSX et une clé d'objet.
 *
 * Vit ici plutôt que dans `app/signup/page.tsx` : Next.js interdit toute
 * exportation nommée d'un fichier `page.tsx` autre que celles qu'il reconnaît
 * (`default`, `metadata`, etc.) — `next build` refuse de compiler sinon.
 */
export const TURNSTILE_CALLBACK_NAME = 'handleTurnstileToken';

/**
 * Même pont, pour `data-error-callback` : Turnstile y passe son code d'erreur
 * (six chiffres, par exemple 110200 quand le domaine n'est pas autorisé).
 * Sans lui, l'erreur restait dans la console du visiteur et le bouton
 * « Créer mon compte » grisé, sans un mot — c'est arrivé le 07/11/2026.
 */
export const TURNSTILE_ERROR_CALLBACK_NAME = 'handleTurnstileError';
