'use client';

import Link from 'next/link';
import Script from 'next/script';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Brand } from '@/components/ignitux-mark';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { TURNSTILE_CALLBACK_NAME, TURNSTILE_ERROR_CALLBACK_NAME } from '@/lib/turnstile';

const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

export default function SignupPage() {
  const { signup } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [acceptedCgu, setAcceptedCgu] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Le code de la dernière panne de la case anti-robot, tant qu'elle dure.
  const [captchaPanne, setCaptchaPanne] = useState<string | null>(null);
  const pannesSignalees = useRef(new Set<string>());

  /** La case anti-robot est en panne : on le dit, et on prévient — une fois par code. */
  const signalerPanne = useCallback((code: string) => {
    setCaptchaPanne(code);
    if (pannesSignalees.current.has(code)) return;
    pannesSignalees.current.add(code);
    api.signalerEchecAntiRobot(code);
  }, []);

  // Le widget Cloudflare Turnstile appelle ces fonctions par leur nom (voir
  // data-callback et data-error-callback ci-dessous) — il ne connaît rien de
  // React, donc le pont passe par `window`.
  useEffect(() => {
    const bridge = window as unknown as Record<string, ((valeur: string) => unknown) | undefined>;
    bridge[TURNSTILE_CALLBACK_NAME] = (token: string) => {
      setCaptchaToken(token);
      setCaptchaPanne(null); // Turnstile réessaie seul : une panne passagère se referme ici.
    };
    bridge[TURNSTILE_ERROR_CALLBACK_NAME] = (code: string) => {
      signalerPanne(String(code));
      // Vrai : l'erreur est prise en charge, Turnstile ne la relance pas dans la console.
      return true;
    };
    return () => {
      delete bridge[TURNSTILE_CALLBACK_NAME];
      delete bridge[TURNSTILE_ERROR_CALLBACK_NAME];
    };
  }, [signalerPanne]);

  // Une clé absente du build ne fait pas d'erreur Turnstile lisible : on la repère soi-même.
  useEffect(() => {
    if (!TURNSTILE_SITE_KEY && process.env.NODE_ENV === 'production') signalerPanne('cle-absente');
  }, [signalerPanne]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!acceptedCgu || !captchaToken) return;
    setError(null);
    setIsSubmitting(true);
    try {
      await signup(email, password, captchaToken, acceptedCgu);
      router.replace('/roles');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Impossible de créer le compte.');
      // Un jeton Turnstile est à usage unique : qu'il ait échoué chez
      // Cloudflare ou que l'inscription ait échoué ensuite (email déjà pris,
      // etc.), le renvoyer ferait échouer la prochaine tentative pour une
      // raison invisible à la personne. On redemande une vérification fraîche.
      setCaptchaToken(null);
      (
        window as unknown as { turnstile?: { reset?: () => void } }
      ).turnstile?.reset?.();
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className="page page--scene">
      <Brand />
      <h1>Créer un compte</h1>
      <form className="card" onSubmit={handleSubmit}>
        {error && <p className="error">{error}</p>}
        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="password">Mot de passe</label>
          <input
            id="password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            aria-describedby="password-regle"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {/* La règle était appliquée mais jamais dite : on ne l'apprenait
              qu'en la heurtant, dans une bulle écrite par le navigateur, donc
              pas forcément en français. Elle est maintenant énoncée avant. */}
          <p className="muted" id="password-regle" style={{ margin: 0, fontSize: '0.8rem' }}>
            Huit caractères au minimum.
            {password.length > 0 && password.length < 8
              ? ` Il en manque ${8 - password.length}.`
              : ''}
          </p>
        </div>
        <div className="field" style={{ flexDirection: 'row', alignItems: 'baseline', gap: '0.5rem' }}>
          <input
            id="accepte-cgu"
            type="checkbox"
            checked={acceptedCgu}
            onChange={(e) => setAcceptedCgu(e.target.checked)}
            style={{ width: 'auto' }}
          />
          <label htmlFor="accepte-cgu" style={{ margin: 0 }}>
            J&apos;ai lu et j&apos;accepte les{' '}
            <Link href="/cgu">conditions d&apos;utilisation</Link> et la{' '}
            <Link href="/confidentialite">politique de confidentialité</Link>
          </label>
        </div>
        <Script
          src="https://challenges.cloudflare.com/turnstile/v0/api.js"
          strategy="afterInteractive"
          onError={() => signalerPanne('script')}
        />
        <div
          className="cf-turnstile"
          data-sitekey={TURNSTILE_SITE_KEY}
          data-callback={TURNSTILE_CALLBACK_NAME}
          data-error-callback={TURNSTILE_ERROR_CALLBACK_NAME}
        />
        {/* Avant, une panne de la case laissait le bouton grisé sans un mot. */}
        {captchaPanne && (
          <p className="error" role="alert">
            La vérification anti-robot ne fonctionne pas pour l&apos;instant, donc
            l&apos;inscription est bloquée. Nous sommes prévenus.{' '}
            {captchaPanne === 'script'
              ? 'Un bloqueur de publicités peut l’empêcher de se charger : essaie de le désactiver pour ce site, puis recharge la page.'
              : 'Recharge la page dans quelques minutes.'}{' '}
            Si ça continue, écris-nous à <a href="mailto:contact@ignitux.com">contact@ignitux.com</a>.{' '}
            <span className="muted">(code {captchaPanne})</span>
          </p>
        )}
        <button
          className="primary"
          type="submit"
          disabled={isSubmitting || !acceptedCgu || !captchaToken}
        >
          {isSubmitting ? 'Création…' : 'Créer mon compte'}
        </button>
      </form>
      <p className="muted" style={{ marginTop: '1rem' }}>
        Déjà un compte ? <Link href="/login">Se connecter</Link>
      </p>
    </main>
  );
}
