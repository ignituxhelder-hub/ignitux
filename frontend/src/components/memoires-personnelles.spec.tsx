import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Memory } from '@/lib/api';
import { MemoiresPersonnelles } from './memoires-personnelles';

const SOUVENIRS: Memory[] = [
  {
    id: 'm1',
    user_id: 'u1',
    project_id: 'p1',
    category: 'objectif',
    content: 'Ouvrir en mars',
    tags: ['calendrier'],
    created_at: '2026-03-01T10:00:00.000Z',
  },
  {
    id: 'm2',
    user_id: 'u1',
    project_id: null,
    category: 'decision',
    content: 'Ne pas livrer hors département',
    tags: [],
    created_at: '2026-02-20T10:00:00.000Z',
  },
];

describe('MemoiresPersonnelles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('liste les souvenirs de la personne par type et relie ceux de projet', async () => {
    const liste = vi.spyOn(api, 'listMemories').mockResolvedValue(SOUVENIRS);

    render(<MemoiresPersonnelles token="jeton" />);

    expect(await screen.findByRole('heading', { name: 'Objectifs' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Décisions' })).toBeInTheDocument();
    expect(screen.getByText('Ouvrir en mars')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ouvrir le projet associé' })).toHaveAttribute(
      'href',
      '/projects/p1',
    );
    expect(liste).toHaveBeenCalledWith('jeton');
  });

  it('oublie un souvenir après confirmation', async () => {
    vi.spyOn(api, 'listMemories').mockResolvedValue(SOUVENIRS);
    vi.spyOn(api, 'forgetMemory').mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<MemoiresPersonnelles token="jeton" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Oublier : Ouvrir en mars' }));

    expect(api.forgetMemory).toHaveBeenCalledWith('jeton', 'm1');
    expect(await screen.findByRole('status')).toHaveTextContent('Souvenir oublié.');
    expect(screen.queryByText('Ouvrir en mars')).not.toBeInTheDocument();
  });

  it('garde le souvenir si la personne annule la confirmation', async () => {
    vi.spyOn(api, 'listMemories').mockResolvedValue(SOUVENIRS);
    vi.spyOn(api, 'forgetMemory').mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(false);

    render(<MemoiresPersonnelles token="jeton" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Oublier : Ouvrir en mars' }));

    expect(api.forgetMemory).not.toHaveBeenCalled();
    expect(screen.getByText('Ouvrir en mars')).toBeInTheDocument();
  });

  it('permet de relancer le chargement après une erreur', async () => {
    const liste = vi
      .spyOn(api, 'listMemories')
      .mockRejectedValueOnce(new Error('indisponible'))
      .mockResolvedValueOnce([]);

    render(<MemoiresPersonnelles token="jeton" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Réessayer' }));

    expect(await screen.findByText('Aucun souvenir enregistré pour le moment.')).toBeInTheDocument();
    expect(liste).toHaveBeenCalledTimes(2);
  });
});
