import { describe, expect, it, vi } from 'vitest';
import { aliasApiV1, retirerPrefixeApiV1 } from './api-versioning.js';

describe('alias de version API', () => {
  it('retire v1 au début du chemin et conserve la requête', () => {
    expect(retirerPrefixeApiV1('/v1/auth/login?source=web')).toBe('/auth/login?source=web');
    expect(retirerPrefixeApiV1('/v1')).toBe('/');
    expect(retirerPrefixeApiV1('/v1/')).toBe('/');
  });

  it('ne modifie pas un autre préfixe ni un v1 situé dans le chemin', () => {
    expect(retirerPrefixeApiV1('/v10/auth/login')).toBe('/v10/auth/login');
    expect(retirerPrefixeApiV1('/identite/verifications/v1/document')).toBe(
      '/identite/verifications/v1/document',
    );
    expect(retirerPrefixeApiV1('/auth/login?next=/v1/projects')).toBe(
      '/auth/login?next=/v1/projects',
    );
  });

  it('réécrit le chemin avant de passer au routeur', () => {
    const requete = { url: '/v1/projects?limit=5' };
    const suivant = vi.fn();

    aliasApiV1(requete as never, {} as never, suivant);

    expect(requete.url).toBe('/projects?limit=5');
    expect(suivant).toHaveBeenCalledOnce();
  });
});
