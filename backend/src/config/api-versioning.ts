import type { RequestHandler } from 'express';

/**
 * Retire le préfixe public `/v1` avant le routage NestJS.
 *
 * Les routes historiques restent actives pendant que les clients migrent.
 * Le préfixe n'est retiré qu'à une frontière de segment : `/v10` et les
 * chemins qui contiennent simplement `v1` ne sont pas modifiés.
 */
export function retirerPrefixeApiV1(url: string): string {
  const indexQuery = url.indexOf('?');
  const chemin = indexQuery === -1 ? url : url.slice(0, indexQuery);
  const query = indexQuery === -1 ? '' : url.slice(indexQuery);

  if (chemin === '/v1') return `/${query}`;
  if (chemin.startsWith('/v1/')) return `${chemin.slice(3)}${query}`;
  return url;
}

/** Alias additif : `/v1/...` et `/...` aboutissent au même contrôleur. */
export const aliasApiV1: RequestHandler = (requete, _reponse, suivant) => {
  requete.url = retirerPrefixeApiV1(requete.url);
  suivant();
};
