'use client';

import Link from 'next/link';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api, type ChatMessage, type MemoryCategory, type Project } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import {
  CreditsProvider,
  erreurIgini,
  MessageErreurIgini,
  PrixIgini,
  useCredits,
  usePrixIgini,
  type ErreurIgini,
} from './prix-igini';

// Global (pas ancré à `$`) : trouvaille de la revue finale, le prompt
// système ne garantit aucun ordre entre les deux marqueurs (chacun dit
// juste « termine ta réponse par… »), et l'ancienne version, ancrée en fin
// de chaîne, ratait le premier marqueur dès que l'ordre n'était pas
// exactement projet-puis-souvenir. Un balayage global retire chaque
// occurrence où qu'elle soit, dans n'importe quel ordre.
const MARQUEUR_RE = /\n?\[\[(projet|souvenir|objectif|suggestion|contexte|confirmer):\s*([^\]]+)\]\]/g;

/** Le message qu'envoie le bouton de confirmation : un oui que le serveur reconnaît. */
export const MESSAGE_CONFIRMATION = 'Oui, je confirme.';

function contexteProjetAccessible(
  projectId: string | null | undefined,
  projects: Project[],
  projectsLoaded: boolean,
  initialProjectId?: string,
): boolean {
  if (!projectId) return true;
  if (!projectsLoaded) return projectId === initialProjectId;
  return projectId === initialProjectId || projects.some((project) => project.id === projectId);
}

/**
 * Le prix d'une étape proposée par IGINI, à confirmer avant qu'elle ne soit
 * lancée (et payée). Le marqueur est écrit par le serveur, jamais par le
 * modèle : `[[confirmer: <outil> <projet> <crédits>]]`. Le bouton envoie une
 * confirmation STRUCTURÉE (outil, projet, crédits) avec « Oui, je confirme. » :
 * c'est elle que le serveur compare au marqueur. Un « oui » tapé ne lance rien.
 */
export function extraireConfirmation(
  contenu: string,
): { outil: string; projetId: string; credits: number } | null {
  const trouve = /\[\[confirmer:\s*(\S+)\s+(\S+)\s+(\d+)\s*\]\]/.exec(contenu);
  if (!trouve) return null;
  return { outil: trouve[1], projetId: trouve[2], credits: Number(trouve[3]) };
}

export function extraireMarqueurs(contenu: string): {
  texte: string;
  projetId: string | null;
  souvenirSuggere: string | null;
  objectifSuggere?: string | null;
  prochaineEtape?: string | null;
  contexteProjetId?: string | null;
} {
  let projetId: string | null = null;
  let souvenirSuggere: string | null = null;
  let objectifSuggere: string | null = null;
  let prochaineEtape: string | null = null;
  let contexteProjetId: string | null = null;

  const texte = contenu
    .replace(MARQUEUR_RE, (_correspondance, type: string, valeur: string) => {
      // Si le modèle répète un marqueur par erreur, on garde le premier
      // rencontré — le prompt système dit explicitement « jamais plus
      // d'une fois par réponse », un second serait une anomalie à ignorer
      // plutôt qu'à laisser écraser le premier.
      if (type === 'projet' && projetId === null) projetId = valeur.trim();
      if (type === 'souvenir' && souvenirSuggere === null) souvenirSuggere = valeur.trim();
      if (type === 'objectif' && objectifSuggere === null) objectifSuggere = valeur.trim();
      if (type === 'suggestion' && prochaineEtape === null) prochaineEtape = valeur.trim();
      if (type === 'contexte' && contexteProjetId === null && /^[0-9a-f-]{36}$/i.test(valeur.trim())) {
        contexteProjetId = valeur.trim();
      }
      return '';
    })
    .trim();

  const resultat = { texte, projetId, souvenirSuggere };
  if (!objectifSuggere && !prochaineEtape && !contexteProjetId) return resultat;
  return { ...resultat, objectifSuggere, prochaineEtape, contexteProjetId };
}

/**
 * Chaque message à IGINI se paie un crédit (barème : « discuter », par
 * message), sur le solde de la personne — le chat n'est attaché à aucun
 * projet. Le solde se lit à l'ouverture du panneau.
 */
export function ChatIgini({ onClose, initialProjectId }: { onClose: () => void; initialProjectId?: string }) {
  const { token } = useAuth();
  return (
    <CreditsProvider token={token}>
      <PanneauChat onClose={onClose} initialProjectId={initialProjectId} />
    </CreditsProvider>
  );
}

function PanneauChat({ onClose, initialProjectId }: { onClose: () => void; initialProjectId?: string }) {
  const { token } = useAuth();
  const credits = useCredits();
  const prix = usePrixIgini('discuter');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectId, setProjectId] = useState(initialProjectId ?? '');
  const [brouillon, setBrouillon] = useState('');
  const [envoiEnCours, setEnvoiEnCours] = useState(false);
  const [erreur, setErreur] = useState<ErreurIgini | null>(null);
  const finRef = useRef<HTMLDivElement>(null);
  const projectChangedManually = useRef(false);

  useEffect(() => {
    if (!token) return;
    let active = true;
    api
      .chatHistory(token)
      .then((historique) => {
        if (!active) return;
        setMessages(historique);
        if (initialProjectId || projectChangedManually.current) return;

        const derniereReponse = [...historique].reverse().find((message) => message.role === 'igini');
        const contexte = derniereReponse ? extraireMarqueurs(derniereReponse.content).contexteProjetId : null;
        if (contexte) setProjectId(contexte);
      })
      .catch(() => {
        if (active) setErreur({ message: 'Impossible de charger la conversation.', voirCredits: false });
      });

    return () => {
      active = false;
    };
  }, [initialProjectId, token]);

  useEffect(() => {
    if (!token) return;
    let active = true;
    api
      .listProjects(token)
      .then((liste) => {
        if (active) setProjects(liste);
      })
      .catch(() => {
        if (active) setProjects([]);
      })
      .finally(() => {
        if (active) setProjectsLoaded(true);
      });

    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    if (!projectsLoaded || initialProjectId || projectChangedManually.current || !projectId) return;
    if (!projects.some((project) => project.id === projectId)) setProjectId('');
  }, [initialProjectId, projectId, projects, projectsLoaded]);

  useEffect(() => {
    if (initialProjectId) setProjectId(initialProjectId);
  }, [initialProjectId]);

  useEffect(() => {
    // jsdom (l'environnement de test) n'implémente pas scrollIntoView du
    // tout — l'appel optionnel évite un TypeError qui n'existe pas dans un
    // vrai navigateur, où la méthode est toujours présente.
    finRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages]);

  async function envoyer(event: FormEvent) {
    event.preventDefault();
    await envoyerContenu(brouillon.trim());
  }

  async function envoyerContenu(
    contenu: string,
    confirmation?: { outil: string; projectId: string; credits: number },
    projectContextId?: string | null,
  ) {
    if (!token || !contenu || envoiEnCours || prix?.insuffisant) return;

    setBrouillon('');
    setErreur(null);
    setEnvoiEnCours(true);
    setMessages((precedents) => [
      ...precedents,
      { id: `temp-${Date.now()}`, role: 'user', content: contenu, created_at: new Date().toISOString() },
    ]);

    try {
      const contexte = (projectContextId ?? confirmation?.projectId ?? projectId) || undefined;
      const reponse = await api.sendChatMessage(token, contenu, confirmation, contexte);
      setMessages((precedents) => [...precedents, reponse]);
      credits?.actualiser();
    } catch (error) {
      setErreur(erreurIgini(error, 'Impossible de contacter IGINI.'));
    } finally {
      setEnvoiEnCours(false);
    }
  }

  return (
    <div className="panneau-chat-igini" role="dialog" aria-label="Discuter avec IGINI">
      <header className="panneau-chat-igini__entete">
        <span>IGINI</span>
        <button type="button" onClick={onClose} aria-label="Fermer le chat">
          ✕
        </button>
      </header>

      <div className="panneau-chat-igini__contexte">
        <label htmlFor="chat-igini-projet">Projet suivi</label>
        <select
          id="chat-igini-projet"
          aria-label="Projet suivi par IGINI"
          value={projectId}
          onChange={(event) => {
            projectChangedManually.current = true;
            setProjectId(event.target.value);
          }}
          disabled={envoiEnCours || !projectsLoaded}
        >
          <option value="">Aucun projet sélectionné</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.title}
            </option>
          ))}
        </select>
        <small>
          {!projectsLoaded
            ? 'Chargement des projets…'
            : projectId
              ? 'IGINI prend en compte les objectifs, la mémoire et les tâches ouvertes de ce projet.'
              : 'Sans projet, IGINI répond sans contexte de projet.'}
        </small>
      </div>

      <div className="panneau-chat-igini__messages">
        {messages.map((message, index) => (
          <MessageIgini
            key={message.id}
            message={message}
            token={token}
            projectIdContext={message.project_id}
            projectContextAccessible={contexteProjetAccessible(
              message.project_id ?? extraireMarqueurs(message.content).contexteProjetId,
              projects,
              projectsLoaded,
              initialProjectId,
            )}
            onSuggestion={(suggestion, suggestionProjectId) =>
              void envoyerContenu(
                `Aide-moi à avancer sur cette étape : ${suggestion}`,
                undefined,
                suggestionProjectId,
              )
            }
            // Seul le dernier message peut être confirmé : le serveur n'accepte
            // un oui qu'à la proposition qui le précède immédiatement.
            onConfirmer={
              index === messages.length - 1 && message.role === 'igini' && !envoiEnCours
                ? (c) =>
                    void envoyerContenu(
                      MESSAGE_CONFIRMATION,
                      { outil: c.outil, projectId: c.projetId, credits: c.credits },
                      c.projetId,
                    )
                : undefined
            }
          />
        ))}
        <div ref={finRef} />
      </div>

      <MessageErreurIgini erreur={erreur} className="panneau-chat-igini__erreur" />
      {/* Discret : une ligne, en petit, juste au-dessus de la saisie. */}
      <PrixIgini generateur="discuter" className="panneau-chat-igini__prix" />

      <form className="panneau-chat-igini__saisie" onSubmit={envoyer}>
        <input
          type="text"
          value={brouillon}
          onChange={(event) => setBrouillon(event.target.value)}
          placeholder="Écris à IGINI…"
          aria-label="Ton message"
          disabled={envoiEnCours}
        />
        <button
          type="submit"
          className="primary"
          disabled={envoiEnCours || !brouillon.trim() || !!prix?.insuffisant}
        >
          Envoyer
        </button>
      </form>
    </div>
  );
}

function MessageIgini({
  message,
  token,
  projectIdContext,
  projectContextAccessible,
  onConfirmer,
  onSuggestion,
}: {
  message: ChatMessage;
  token: string | null;
  projectIdContext?: string | null;
  projectContextAccessible: boolean;
  onConfirmer?: (confirmation: { outil: string; projetId: string; credits: number }) => void;
  onSuggestion?: (suggestion: string, projectId: string) => void;
}) {
  const {
    texte,
    projetId,
    souvenirSuggere,
    objectifSuggere,
    prochaineEtape,
    contexteProjetId,
  } =
    message.role === 'igini'
      ? extraireMarqueurs(message.content)
      : {
          texte: message.content,
          projetId: null,
          souvenirSuggere: null,
          objectifSuggere: null,
          prochaineEtape: null,
          contexteProjetId: null,
        };
  const projectIdEffectif = projectIdContext ?? contexteProjetId;
  const confirmation = onConfirmer ? extraireConfirmation(message.content) : null;
  const [memoiresEnregistrees, setMemoiresEnregistrees] = useState<MemoryCategory[]>([]);
  const [enregistrementEnCours, setEnregistrementEnCours] = useState(false);
  const [erreurMemoire, setErreurMemoire] = useState(false);

  async function enregistrerMemoire(categorie: 'fact' | 'objectif', contenu: string) {
    if (!token || enregistrementEnCours) return;
    setEnregistrementEnCours(true);
    setErreurMemoire(false);
    try {
      await api.createMemory(token, projectIdEffectif ?? undefined, categorie, contenu);
      setMemoiresEnregistrees((previous) => [...previous, categorie]);
    } catch {
      setErreurMemoire(true);
    } finally {
      setEnregistrementEnCours(false);
    }
  }

  return (
    <div className={`panneau-chat-igini__message panneau-chat-igini__message--${message.role}`}>
      <p style={{ margin: 0 }}>{texte}</p>
      {confirmation && (
        <button type="button" className="panneau-chat-igini__action" onClick={() => onConfirmer?.(confirmation)}>
          Confirmer — <span className="credits-montant">{confirmation.credits}</span>{' '}
          {confirmation.credits > 1 ? 'crédits' : 'crédit'}
        </button>
      )}
      {projetId && (
        <Link href={`/projects/${projetId}`} className="panneau-chat-igini__action">
          Voir le projet →
        </Link>
      )}
      {prochaineEtape && projectIdEffectif && projectContextAccessible && (
        <button
          type="button"
          className="panneau-chat-igini__action"
          onClick={() => onSuggestion?.(prochaineEtape, projectIdEffectif)}
        >
          Continuer avec cette étape
        </button>
      )}
      {souvenirSuggere && projectContextAccessible && !memoiresEnregistrees.includes('fact') && (
        <button
          type="button"
          className="panneau-chat-igini__action"
          onClick={() => void enregistrerMemoire('fact', souvenirSuggere)}
          disabled={enregistrementEnCours}
        >
          Enregistrer ce souvenir
        </button>
      )}
      {objectifSuggere && projectContextAccessible && !memoiresEnregistrees.includes('objectif') && (
        <button
          type="button"
          className="panneau-chat-igini__action"
          onClick={() => void enregistrerMemoire('objectif', objectifSuggere)}
          disabled={enregistrementEnCours}
        >
          Enregistrer cet objectif
        </button>
      )}
      {souvenirSuggere && memoiresEnregistrees.includes('fact') && (
        <p className="panneau-chat-igini__confirmation">Souvenir enregistré.</p>
      )}
      {objectifSuggere && memoiresEnregistrees.includes('objectif') && (
        <p className="panneau-chat-igini__confirmation">Objectif enregistré.</p>
      )}
      {erreurMemoire && <p className="panneau-chat-igini__confirmation">Impossible d&apos;enregistrer en mémoire.</p>}
    </div>
  );
}
