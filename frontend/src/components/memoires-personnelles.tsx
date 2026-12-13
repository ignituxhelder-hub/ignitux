'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api, type Memory, type MemoryCategory } from '@/lib/api';

const CATEGORIES: Array<{ value: MemoryCategory; singulier: string; pluriel: string }> = [
  { value: 'objectif', singulier: 'Objectif', pluriel: 'Objectifs' },
  { value: 'decision', singulier: 'Décision', pluriel: 'Décisions' },
  { value: 'preference', singulier: 'Préférence', pluriel: 'Préférences' },
  { value: 'learning', singulier: 'Apprentissage', pluriel: 'Apprentissages' },
  { value: 'fact', singulier: 'Fait', pluriel: 'Faits' },
  { value: 'error', singulier: 'Erreur', pluriel: 'Erreurs' },
];

export function MemoiresPersonnelles({ token }: { token: string }) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [erreurChargement, setErreurChargement] = useState(false);
  const [erreurAction, setErreurAction] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [suppressionId, setSuppressionId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErreurChargement(false);
    api
      .listMemories(token)
      .then((resultat) => {
        if (active) setMemories(resultat);
      })
      .catch(() => {
        if (active) setErreurChargement(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [reload, token]);

  const groupes = useMemo(
    () =>
      CATEGORIES.map((category) => ({
        ...category,
        memories: memories.filter((memory) => memory.category === category.value),
      })).filter((group) => group.memories.length > 0),
    [memories],
  );

  async function oublier(memory: Memory) {
    if (suppressionId || !window.confirm(`Oublier ce souvenir ?\n\n${memory.content}`)) return;
    setSuppressionId(memory.id);
    setErreurAction(false);
    setMessage(null);
    try {
      await api.forgetMemory(token, memory.id);
      setMemories((precedents) => precedents.filter((item) => item.id !== memory.id));
      setMessage('Souvenir oublié.');
    } catch {
      setErreurAction(true);
    } finally {
      setSuppressionId(null);
    }
  }

  return (
    <section className="card" aria-labelledby="titre-souvenirs-igini" style={{ marginTop: '1.5rem' }}>
      <h2 id="titre-souvenirs-igini" style={{ marginTop: 0 }}>
        Souvenirs d&apos;IGINI
      </h2>
      <p className="muted">
        Voici les souvenirs que tu as enregistrés, personnels et liés à tes projets. Tu peux les
        oublier à tout moment. Les souvenirs ajoutés par d&apos;autres membres restent visibles dans
        la mémoire du projet.
      </p>

      {erreurChargement && (
        <p className="error" role="alert">
          Impossible de charger tes souvenirs.
        </p>
      )}
      {erreurAction && (
        <p className="error" role="alert">
          Cette action n&apos;a pas abouti.
        </p>
      )}
      {message && (
        <p className="notice" role="status">
          <span>{message}</span>
        </p>
      )}
      {loading && <p className="loading">Chargement des souvenirs…</p>}
      {!loading && erreurChargement && (
        <button type="button" className="secondary" onClick={() => setReload((value) => value + 1)}>
          Réessayer
        </button>
      )}
      {!loading && !erreurChargement && memories.length === 0 && (
        <p className="muted">Aucun souvenir enregistré pour le moment.</p>
      )}

      {!loading && !erreurChargement && groupes.length > 0 && (
        <div>
          {groupes.map((group) => (
            <section key={group.value} aria-labelledby={`souvenirs-${group.value}`}>
              <h3 id={`souvenirs-${group.value}`}>{group.pluriel}</h3>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {group.memories.map((memory) => (
                  <li
                    key={memory.id}
                    className="card"
                    style={{ marginBottom: '0.75rem', padding: '0.9rem' }}
                  >
                    <p style={{ marginTop: 0, whiteSpace: 'pre-wrap' }}>{memory.content}</p>
                    <div className="top-bar">
                      <span className="muted">
                        {group.singulier}
                        {memory.tags.length > 0 ? ` · ${memory.tags.join(', ')}` : ''}
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                        {memory.project_id && (
                          <Link href={`/projects/${memory.project_id}`} className="secondary">
                            Ouvrir le projet associé
                          </Link>
                        )}
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => void oublier(memory)}
                          disabled={suppressionId !== null}
                          aria-label={`Oublier : ${memory.content}`}
                        >
                          {suppressionId === memory.id ? 'Oubli…' : 'Oublier'}
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
