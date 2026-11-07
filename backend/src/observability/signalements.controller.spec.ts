import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { signalerErreur } from './rapporteur-erreurs.js';
import { SignalementInscriptionDto, SignalementsController, TriDesSignalements } from './signalements.controller.js';

vi.mock('./rapporteur-erreurs.js', () => ({ signalerErreur: vi.fn() }));

/**
 * Le 07/11/2026, la case anti-robot refusait le domaine ignitux.com : plus
 * personne ne pouvait s'inscrire, et rien ne l'avait signalé. Le navigateur
 * remonte maintenant l'erreur ; cette route la transmet, sans rien laisser
 * passer d'autre qu'un code connu, et sans inonder le salon d'alertes.
 */
describe('signalements du navigateur', () => {
  beforeEach(() => vi.mocked(signalerErreur).mockClear());

  describe('le code signalé', () => {
    const erreurs = (corps: Record<string, unknown>) => validate(plainToInstance(SignalementInscriptionDto, corps));

    it('accepte un code Cloudflare et nos deux codes', async () => {
      for (const code of ['110200', '600010', 'script', 'cle-absente']) {
        expect(await erreurs({ code })).toHaveLength(0);
      }
    });

    it('refuse tout autre texte : rien de libre ne part vers le collecteur', async () => {
      for (const code of ['', 'jean@exemple.fr', '110200 ; autre', '1102000', 'SCRIPT']) {
        expect((await erreurs({ code })).map((e) => e.property)).toContain('code');
      }
    });
  });

  describe('le tri', () => {
    it('laisse partir un code une fois par dix minutes', () => {
      let t = 0;
      const tri = new TriDesSignalements(() => t);
      expect(tri.accepter('110200')).toBe(true);
      t = 9 * 60_000;
      expect(tri.accepter('110200')).toBe(false);
      expect(tri.accepter('script')).toBe(true);
      t = 11 * 60_000;
      expect(tri.accepter('110200')).toBe(true);
    });

    it('plafonne à vingt envois par heure, tous codes confondus', () => {
      let t = 0;
      const tri = new TriDesSignalements(() => t);
      for (let i = 0; i < 20; i++) expect(tri.accepter(String(100000 + i))).toBe(true);
      expect(tri.accepter('999999')).toBe(false);
      t = 61 * 60_000;
      expect(tri.accepter('999999')).toBe(true);
    });
  });

  describe('la route', () => {
    it("transmet l'alerte avec ce que le code veut dire, sans utilisateur", () => {
      new SignalementsController(new TriDesSignalements()).inscription({ code: '110200' });
      expect(signalerErreur).toHaveBeenCalledTimes(1);
      const rapport = vi.mocked(signalerErreur).mock.calls[0][0];
      expect(rapport).toMatchObject({ methode: 'NAVIGATEUR', chemin: '/signup', pile: null, utilisateurId: null });
      expect(rapport.message).toContain('code 110200');
      expect(rapport.message).toContain('Hostname Management');
    });

    it('ne répète pas une alerte déjà partie', () => {
      const controleur = new SignalementsController(new TriDesSignalements());
      controleur.inscription({ code: '110200' });
      controleur.inscription({ code: '110200' });
      expect(signalerErreur).toHaveBeenCalledTimes(1);
    });
  });
});
