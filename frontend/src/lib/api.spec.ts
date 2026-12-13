import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  ApiError,
  OfflineReadError,
  readOfflineState,
  replayOfflineQueue,
  setOfflineStorage,
  setUnauthorizedHandler,
  setUtilisateurActif,
} from './api';

// La file et le cache hors ligne sont cloisonnés par utilisateur : ces
// tests agissent pour une personne connectée, « u1 ».
beforeEach(() => setUtilisateurActif('u1'));
afterEach(() => setUtilisateurActif(null));

function mockFetchOnce(status: number, body: unknown) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }) as unknown as typeof fetch;
}

describe('api', () => {
  afterEach(() => {
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('lève une ApiError avec le message renvoyé par le backend', async () => {
    mockFetchOnce(400, { message: 'Email invalide.' });

    await expect(api.signup('a@b.com', 'x', 'captcha', true)).rejects.toMatchObject({
      message: 'Email invalide.',
      status: 400,
    });
  });

  it('joint les messages quand le backend en renvoie plusieurs', async () => {
    mockFetchOnce(400, { message: ['Erreur 1', 'Erreur 2'] });

    await expect(api.signup('a@b.com', 'x', 'captcha', true)).rejects.toMatchObject({
      message: 'Erreur 1 Erreur 2',
    });
  });

  it('renvoie un message par défaut si le backend ne fournit rien d\'exploitable', async () => {
    mockFetchOnce(500, null);

    await expect(api.signup('a@b.com', 'x', 'captcha', true)).rejects.toMatchObject({
      message: 'Une erreur est survenue.',
      status: 500,
    });
  });

  it('déclenche le handler 401 pour une requête authentifiée (session expirée)', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    mockFetchOnce(401, { message: 'Unauthorized' });

    await expect(api.listProjects('token-expire')).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ne déclenche pas le handler 401 pour un login refusé (pas de session en jeu)', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    mockFetchOnce(401, { message: 'Email ou mot de passe incorrect.' });

    await expect(api.login('a@b.com', 'mauvais')).rejects.toBeInstanceOf(ApiError);
    expect(handler).not.toHaveBeenCalled();
  });

  it('liste les souvenirs de la personne sans demander un projet', async () => {
    mockFetchOnce(200, []);

    await api.listMemories('token');

    const [url, options] = vi.mocked(global.fetch).mock.calls[0];
    expect(new URL(String(url)).pathname).toBe('/memory');
    expect(options?.headers).toMatchObject({ Authorization: 'Bearer token' });
  });

  describe('identité', () => {
    it('récupère une face de document en binaire, avec le jeton', async () => {
      const blob = new Blob([new Uint8Array([0x89, 0x50])], { type: 'image/png' });
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: () => Promise.resolve(blob),
      }) as unknown as typeof fetch;

      const resultat = await api.getDocumentVerification('tok', 'v1', 'back');

      expect(resultat).toBe(blob);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/identite/verifications/v1/document/back'),
        expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
      );
    });

    it('lève une ApiError quand le document est introuvable', async () => {
      mockFetchOnce(404, { message: "Cette vérification n'a pas de verso." });

      await expect(api.getDocumentVerification('tok', 'v1', 'back')).rejects.toMatchObject({
        status: 404,
      });
    });

    it('envoie le consentement explicite avec la signature du mandat', async () => {
      mockFetchOnce(200, { id: 'm1' });

      await api.signerMandat('tok', 'm1', 'Jean Dupont', true);

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/identite/mandats/m1/signer'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ nomComplet: 'Jean Dupont', accepte: true }),
        }),
      );
    });
  });

  describe('cache local et données personnelles', () => {
    /** Un stockage minimal, itérable comme celui attendu par le cache. */
    function fakeStorage() {
      const entries = new Map<string, string>();
      return {
        get length() {
          return entries.size;
        },
        key: (index: number) => [...entries.keys()][index] ?? null,
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => void entries.set(key, value),
        removeItem: (key: string) => void entries.delete(key),
        entries,
      };
    }

    afterEach(() => {
      setOfflineStorage(null);
    });

    it("n'écrit jamais l'export de données dans le stockage du navigateur", async () => {
      // Le cœur du sujet : l'export contient tout le CRM, donc des
      // coordonnées de tiers. Le mettre en cache le laisserait en clair
      // dans le navigateur longtemps après la fermeture de l'onglet, sans
      // que personne l'ait demandé.
      const storage = fakeStorage();
      setOfflineStorage(storage);
      mockFetchOnce(200, { donnees: { relations_professionnelles: { contacts: ['Durand'] } } });

      await api.exportMyData('token');

      expect(storage.entries.size).toBe(0);
    });

    it("ne met pas non plus en cache l'aperçu de suppression", async () => {
      const storage = fakeStorage();
      setOfflineStorage(storage);
      mockFetchOnce(200, { resume: {}, avertissements: [] });

      await api.getDeletionPreview('token');

      expect(storage.entries.size).toBe(0);
    });

    it.each([
      ['getMesVerifications', () => api.getMesVerifications('token')],
      ['getVerificationsEnAttente', () => api.getVerificationsEnAttente('token')],
      ['getTexteMandat', () => api.getTexteMandat('token')],
    ])("ne met pas en cache les données d'identité (%s)", async (_nom, appel) => {
      // La file de revue porte l'identité de tiers : rien de tout cela ne
      // doit rester en clair dans le navigateur d'un administrateur.
      const storage = fakeStorage();
      setOfflineStorage(storage);
      mockFetchOnce(200, [{ id: 'v1', document_type: 'passeport' }]);

      await appel();

      expect(storage.entries.size).toBe(0);
    });

    /**
     * Trouvé en traversant les écrans avec un vrai navigateur, pas en
     * lisant le code : une connexion tentée hors ligne était mise en file
     * comme n'importe quelle écriture, et la file conserve le corps de la
     * requête tel quel. Le mot de passe en clair se retrouvait dans
     * localStorage, et y restait.
     */
    describe('les routes d’authentification n’entrent jamais en file', () => {
      function horsLigne() {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      }

      it('ne conserve pas le mot de passe d’une connexion hors ligne', async () => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        await expect(api.login('victime@exemple.fr', 'MotDePasseSecret')).rejects.toBeInstanceOf(
          ApiError,
        );

        const tout = [...storage.entries.values()].join(' ');
        expect(tout).not.toContain('MotDePasseSecret');
        expect(tout).not.toContain('victime@exemple.fr');
      });

      it('ne conserve pas non plus celui d’une inscription', async () => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        await expect(api.signup('victime@exemple.fr', 'MotDePasseSecret', 'captcha', true)).rejects.toBeInstanceOf(
          ApiError,
        );

        expect([...storage.entries.values()].join(' ')).not.toContain('MotDePasseSecret');
      });

      it('dit que rien n’a été gardé, au lieu de promettre un envoi différé', async () => {
        // « 1 action en attente d'envoi » est faux ici : une connexion en
        // file ne peut pas être rejouée, puisque le rejeu exige un jeton
        // qu'on n'obtient qu'en se connectant. L'entrée resterait là pour
        // toujours, et la personne attendrait quelque chose qui n'arrive
        // jamais.
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        await expect(api.login('a@b.fr', 'x')).rejects.toMatchObject({
          message: expect.stringContaining('ne peut pas être mis de côté'),
          status: 0,
        });
        expect(storage.entries.size).toBe(0);
      });

      it('met toujours en file une écriture ordinaire', async () => {
        // Sinon les tests précédents passeraient pour une mauvaise raison :
        // il suffirait que la file soit cassée partout.
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        await expect(api.createProject('token', 'Mon projet', 'Une description')).rejects.toBeTruthy();

        expect([...storage.entries.values()].join(' ')).toContain('Mon projet');
      });
    });

    /**
     * Les statuts sont un document juridique : rejouer plus tard une
     * régénération (appel Claude payant), une retenue ou un changement de
     * forme juridique, à un moment où la personne ne regarde plus, ferait
     * plus de mal qu'un échec immédiat.
     */
    describe('les écritures de statuts n’entrent jamais en file', () => {
      function horsLigne() {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      }
      const dto = {
        capitalCents: 100000,
        headOffice: '1 rue X',
        durationYears: 99,
        associates: [{ fullName: 'A', shareBasisPoints: 10000 }],
      };

      it.each([
        ['retenirStatuts', () => api.retenirStatuts('token', 'p1')],
        ['deverrouillerStatuts', () => api.deverrouillerStatuts('token', 'p1')],
        ['genererStatuts', () => api.genererStatuts('token', 'p1', dto)],
        ['regenererStatuts', () => api.regenererStatuts('token', 'p1', dto)],
        ['modifierStatuts', () => api.modifierStatuts('token', 'p1', 'texte')],
        ['confirmerFormeJuridique', () => api.confirmerFormeJuridique('token', 'p1', 'SAS')],
      ])('%s échoue tout de suite, sans rien mettre en file', async (_nom, appel) => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        const erreur = await appel().catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(ApiError);
        expect(erreur).toMatchObject({ status: 0 });
        expect(readOfflineState().pending).toHaveLength(0);
        expect(storage.entries.size).toBe(0);
      });

      it('sert toujours la lecture des statuts depuis le cache', async () => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        mockFetchOnce(200, { id: 'b1', content: 'Article 1' });
        await api.getStatuts('token', 'p1');

        horsLigne();
        const erreur = await api.getStatuts('token', 'p1').catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(OfflineReadError);
        expect((erreur as OfflineReadError).data).toMatchObject({ content: 'Article 1' });
      });
    });

    /**
     * Le dossier de création : cocher une pièce, marquer comme déposé ou
     * rouvrir sont des déclarations sur ce que la personne a fait elle-même.
     * Les rejouer plus tard, à son insu, pourrait affirmer un dépôt annulé
     * entre-temps.
     */
    describe('les écritures du dossier de création n’entrent jamais en file', () => {
      function horsLigne() {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      }

      it.each([
        ['cocherPiecesDossier', () => api.cocherPiecesDossier('token', 'p1', ['justificatif_siege'])],
        ['marquerDossierDepose', () => api.marquerDossierDepose('token', 'p1', 'REF-1')],
        ['rouvrirDossier', () => api.rouvrirDossier('token', 'p1')],
      ])('%s échoue tout de suite, sans rien mettre en file', async (_nom, appel) => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        const erreur = await appel().catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(ApiError);
        expect(erreur).toMatchObject({ status: 0 });
        expect(readOfflineState().pending).toHaveLength(0);
        expect(storage.entries.size).toBe(0);
      });

      // La lecture reste mise en cache, mais n'est jamais servie comme un
      // succès : hors ligne, elle lève OfflineReadError (copie datée). La
      // section du dossier choisit de ne pas l'afficher et montre « Réessayer ».
      it('hors ligne, la lecture du dossier lève OfflineReadError avec la copie en cache (pas un succès)', async () => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        mockFetchOnce(200, { forme: 'SAS', pieces: [] });
        await api.getDossierCreation('token', 'p1');

        horsLigne();
        const erreur = await api.getDossierCreation('token', 'p1').catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(OfflineReadError);
        expect((erreur as OfflineReadError).data).toMatchObject({ forme: 'SAS' });
      });
    });

    /**
     * L'immatriculation : la fiche vient du Kbis de la personne et l'écriture
     * de capital entre dans sa comptabilité. Rejouer plus tard une fiche, une
     * suppression ou une écriture comptable, à son insu, serait pire qu'un
     * échec immédiat.
     */
    /**
     * L’évaluation de financement : une demande lance une génération payante,
     * et une validation envoie le rapport à l’entrepreneur. Ni l’une ni l’autre
     * ne doit partir plus tard, au retour du réseau, sans personne devant l’écran.
     */
    describe('les écritures d’évaluation de financement n’entrent jamais en file', () => {
      it.each([
        ['demanderEvaluation', () => api.demanderEvaluation('token', 'p1')],
        ['modifierEvaluation', () => api.modifierEvaluation('token', 'e1', [{ section: 'resume', valeur: 'x' }])],
        ['validerEvaluation', () => api.validerEvaluation('token', 'e1')],
        ['refaireEvaluation', () => api.refaireEvaluation('token', 'e1', 'reprends')],
        ['refuserEvaluation', () => api.refuserEvaluation('token', 'e1', 'flou')],
      ])('%s échoue tout de suite, sans rien mettre en file', async (_nom, appel) => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

        const erreur = await appel().catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(ApiError);
        expect(erreur).toMatchObject({ status: 0 });
        expect(readOfflineState().pending).toHaveLength(0);
      });
    });

    describe('les écritures d’immatriculation n’entrent jamais en file', () => {
      function horsLigne() {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      }
      const saisie = {
        siren: '732829320',
        legalName: 'Ma Société',
        headOffice: '1 rue X, 75001 Paris',
        registeredOn: '2026-10-01',
      };

      it.each([
        ['enregistrerImmatriculation', () => api.enregistrerImmatriculation('token', 'p1', saisie)],
        ['supprimerImmatriculation', () => api.supprimerImmatriculation('token', 'p1')],
        ['enregistrerCapitalImmatriculation', () => api.enregistrerCapitalImmatriculation('token', 'p1', { montantCents: 100000, date: '2026-10-01' })],
      ])('%s échoue tout de suite, sans rien mettre en file', async (_nom, appel) => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        horsLigne();

        const erreur = await appel().catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(ApiError);
        expect(erreur).toMatchObject({ status: 0 });
        expect(readOfflineState().pending).toHaveLength(0);
        expect(storage.entries.size).toBe(0);
      });

      it('hors ligne, la lecture de la fiche lève OfflineReadError (jamais un succès)', async () => {
        const storage = fakeStorage();
        setOfflineStorage(storage);
        mockFetchOnce(200, { registration: null, suggestion: null });
        await api.getImmatriculation('token', 'p1');

        horsLigne();
        const erreur = await api.getImmatriculation('token', 'p1').catch((e: unknown) => e);
        expect(erreur).toBeInstanceOf(OfflineReadError);
      });

      it('envoie la saisie en PUT avec le jeton, champs facultatifs à null', async () => {
        mockFetchOnce(200, { registration: null, suggestion: null });
        await api.enregistrerImmatriculation('token', 'p1', { ...saisie, siret: null, vatNumber: null });

        const [url, options] = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(new URL(String(url)).pathname).toBe('/projects/p1/immatriculation');
        expect(options.method).toBe('PUT');
        expect(options.headers.Authorization).toBe('Bearer token');
        expect(JSON.parse(options.body)).toEqual({ ...saisie, siret: null, vatNumber: null });
      });

      it('envoie en POST le montant et la date affichés, rien d’autre', async () => {
        mockFetchOnce(201, { entryId: 'e1', proposition: null, dejaEnregistree: true, raison: null });
        await api.enregistrerCapitalImmatriculation('token', 'p1', { montantCents: 100000, date: '2026-10-01' });

        const [url, options] = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(new URL(String(url)).pathname).toBe('/projects/p1/immatriculation/capital');
        expect(options.method).toBe('POST');
        expect(options.headers.Authorization).toBe('Bearer token');
        expect(JSON.parse(options.body)).toEqual({ montantCents: 100000, date: '2026-10-01' });
      });

      it('garde chaque message de validation du serveur, un par un', async () => {
        mockFetchOnce(400, { message: ['Le SIREN doit compter 9 chiffres.', 'La clé TVA ne correspond pas.'] });

        const erreur = await api.enregistrerImmatriculation('token', 'p1', saisie).catch((e: unknown) => e);

        expect(erreur).toBeInstanceOf(ApiError);
        expect((erreur as ApiError).status).toBe(400);
        expect((erreur as ApiError).messages).toEqual([
          'Le SIREN doit compter 9 chiffres.',
          'La clé TVA ne correspond pas.',
        ]);
        expect((erreur as ApiError).message).toBe('Le SIREN doit compter 9 chiffres. La clé TVA ne correspond pas.');
      });
    });

    it('continue de mettre en cache une lecture ordinaire', async () => {
      // Sinon le test précédent passerait pour une mauvaise raison : il
      // suffirait que le cache soit cassé partout.
      const storage = fakeStorage();
      setOfflineStorage(storage);
      mockFetchOnce(200, [{ id: 'p1', title: 'Projet' }]);

      await api.listProjects('token');

      expect(storage.entries.size).toBeGreaterThan(0);
    });

    /**
     * L'ÂGE DE CAPTURE — ce qui empêche une écriture hors ligne d'effacer
     * du travail plus récent.
     *
     * Chaque écriture rejouée part avec le nombre de millisecondes écoulées
     * depuis sa mise en file. Le serveur reconstitue l'instant de capture sur
     * SA propre horloge et refuse l'écriture si la ressource a bougé depuis.
     *
     * Un âge, et non une date : une date viendrait de l'horloge de l'appareil,
     * et une montre en retard de dix minutes ferait refuser tout ce que la
     * personne a fait hors ligne. C'est précisément la panne que ce dispositif
     * doit éviter, pas provoquer.
     */
    describe('l’âge de capture accompagne les écritures rejouées', () => {
      const T0 = new Date('2026-09-24T12:00:00.000Z').getTime();

      function horsLigne() {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      }

      /** Rebranche le réseau et note les en-têtes de chaque envoi. */
      function enLigneEnNotant(statut = 200) {
        const envois: Array<{ url: string; headers: Record<string, string> }> = [];
        global.fetch = vi.fn().mockImplementation((url: string, init: RequestInit) => {
          envois.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
          return Promise.resolve({
            ok: statut >= 200 && statut < 300,
            status: statut,
            json: () => Promise.resolve({ message: 'Ce projet a changé pendant que tu étais hors ligne.' }),
          });
        }) as unknown as typeof fetch;
        return envois;
      }

      afterEach(() => {
        vi.useRealTimers();
      });

      it('envoie le temps écoulé depuis la mise en file, pas une date', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        setOfflineStorage(fakeStorage());
        horsLigne();
        await expect(api.updateProject('t', 'p1', 'Titre', 'Corps')).rejects.toBeDefined();

        vi.setSystemTime(T0 + 5 * 60_000);
        const envois = enLigneEnNotant();
        await replayOfflineQueue('t');

        expect(envois).toHaveLength(1);
        expect(envois[0].headers['X-Ignitux-Capture-Age']).toBe(String(5 * 60_000));
      });

      it('ne le pose pas sur une écriture envoyée directement', async () => {
        // Le garde du serveur ne s'adresse qu'aux écritures revenues du froid.
        // Une écriture en ligne n'a pas d'âge à comparer : se mesurer à
        // soi-même n'aurait aucun sens, et refuserait du travail en cours.
        setOfflineStorage(fakeStorage());
        const envois = enLigneEnNotant();

        await api.updateProject('t', 'p1', 'Titre', 'Corps');

        expect(envois[0].headers['X-Ignitux-Capture-Age']).toBeUndefined();
      });

      it('ne fait pas se heurter deux modifications du même projet', async () => {
        // Le piège : la première écriture rejouée repousse la date de dernière
        // modification à maintenant. Sans cette règle, la seconde — capturée
        // avant — se ferait refuser, et la personne lirait « ce projet a changé
        // pendant que tu étais hors ligne » alors que ce qui a changé est sa
        // propre écriture, partie dix millisecondes plus tôt.
        setOfflineStorage(fakeStorage());
        horsLigne();
        await expect(api.updateProject('t', 'p1', 'Premier', 'a')).rejects.toBeDefined();
        await expect(api.updateProjectSector('t', 'p1', 'agriculture')).rejects.toBeDefined();

        const envois = enLigneEnNotant();
        await replayOfflineQueue('t');

        expect(envois).toHaveLength(2);
        expect(envois[0].headers['X-Ignitux-Capture-Age']).toBeDefined();
        expect(envois[1].headers['X-Ignitux-Capture-Age']).toBeUndefined();
      });

      it('garde la protection sur une ressource différente', async () => {
        setOfflineStorage(fakeStorage());
        horsLigne();
        await expect(api.updateProject('t', 'p1', 'Premier', 'a')).rejects.toBeDefined();
        await expect(api.updateTaskStatus('t', 'tache-1', 'done')).rejects.toBeDefined();

        const envois = enLigneEnNotant();
        await replayOfflineQueue('t');

        expect(envois).toHaveLength(2);
        expect(envois[0].headers['X-Ignitux-Capture-Age']).toBeDefined();
        // Deux lignes distinctes en base : rien ne justifie de baisser la garde.
        expect(envois[1].headers['X-Ignitux-Capture-Age']).toBeDefined();
      });

      it('un refus 409 part dans les « refusées », avec la raison du serveur', async () => {
        // C'est ce qui rend le dispositif honnête : l'écriture n'est ni
        // appliquée ni jetée, et la personne lit pourquoi.
        setOfflineStorage(fakeStorage());
        horsLigne();
        await expect(api.updateProject('t', 'p1', 'Titre', 'Corps')).rejects.toBeDefined();

        enLigneEnNotant(409);
        const bilan = await replayOfflineQueue('t');

        expect(bilan.rejected).toBe(1);
        const refusees = readOfflineState().rejected;
        expect(refusees).toHaveLength(1);
        expect(refusees[0].status).toBe(409);
        expect(refusees[0].reason).toContain('hors ligne');
      });
    });
  });
});

describe('api — exécution IA des tâches et de la conformité', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function appelEnvoye() {
    const [url, init] = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    return { url: String(url), init: init as RequestInit };
  }

  it('runTask envoie POST /projects/p/tasks/x/run avec le jeton', async () => {
    mockFetchOnce(201, { id: 'x', ai_status: 'a_valider' });

    const tache = await api.runTask('t', 'p', 'x');

    const { url, init } = appelEnvoye();
    expect(url).toMatch(/\/projects\/p\/tasks\/x\/run$/);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t');
    expect(tache.ai_status).toBe('a_valider');
  });

  it('validateTask envoie POST .../validate', async () => {
    mockFetchOnce(201, { id: 'x', ai_status: 'valide' });
    await api.validateTask('t', 'p', 'x');
    const { url, init } = appelEnvoye();
    expect(url).toMatch(/\/projects\/p\/tasks\/x\/validate$/);
    expect(init.method).toBe('POST');
  });

  it('refuseTask envoie le motif dans le corps', async () => {
    mockFetchOnce(201, { id: 'x', ai_status: 'refuse' });
    await api.refuseTask('t', 'p', 'x', 'Trop vague');
    const { url, init } = appelEnvoye();
    expect(url).toMatch(/\/projects\/p\/tasks\/x\/refuse$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'Trop vague' });
  });

  it('refuseTask sans motif envoie un corps JSON vide de motif', async () => {
    mockFetchOnce(201, { id: 'x' });
    await api.refuseTask('t', 'p', 'x');
    expect(JSON.parse(appelEnvoye().init.body as string)).toEqual({});
  });

  it('runCompliance, validateCompliance et refuseCompliance visent /compliance/:id', async () => {
    mockFetchOnce(201, { requirement_id: 'r1', status: 'a_valider' });
    await api.runCompliance('t', 'p', 'r1');
    expect(appelEnvoye().url).toMatch(/\/projects\/p\/compliance\/r1\/run$/);

    mockFetchOnce(201, { requirement_id: 'r1', status: 'valide' });
    await api.validateCompliance('t', 'p', 'r1');
    expect(appelEnvoye().url).toMatch(/\/projects\/p\/compliance\/r1\/validate$/);

    mockFetchOnce(201, { requirement_id: 'r1', status: 'refuse' });
    await api.refuseCompliance('t', 'p', 'r1', 'Non');
    const { url, init } = appelEnvoye();
    expect(url).toMatch(/\/projects\/p\/compliance\/r1\/refuse$/);
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'Non' });
  });
  describe('hors ligne : jamais mises en file', () => {
    afterEach(() => setOfflineStorage(null));

    const appels: Array<[string, () => Promise<unknown>]> = [
      ['runTask', () => api.runTask('t', 'p', 'x')],
      ['validateTask', () => api.validateTask('t', 'p', 'x')],
      ['refuseTask', () => api.refuseTask('t', 'p', 'x', 'non')],
      ['runCompliance', () => api.runCompliance('t', 'p', 'r1')],
      ['validateCompliance', () => api.validateCompliance('t', 'p', 'r1')],
      ['refuseCompliance', () => api.refuseCompliance('t', 'p', 'r1', 'non')],
    ];

    it.each(appels)('%s échoue au lieu d’entrer en file', async (_nom, appel) => {
      const entries = new Map<string, string>();
      setOfflineStorage({
        get length() {
          return entries.size;
        },
        key: (i: number) => [...entries.keys()][i] ?? null,
        getItem: (k: string) => entries.get(k) ?? null,
        setItem: (k: string, v: string) => void entries.set(k, v),
        removeItem: (k: string) => void entries.delete(k),
      });
      global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

      await expect(appel()).rejects.toMatchObject({ name: 'ApiError', message: expect.stringContaining('mis de côté') });
      expect(entries.size).toBe(0);
    });
  });
});
