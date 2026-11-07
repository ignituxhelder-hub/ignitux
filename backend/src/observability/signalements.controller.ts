import { Body, Controller, HttpCode, HttpStatus, Logger, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, Matches } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { signalerErreur } from './rapporteur-erreurs.js';

/**
 * Les codes que le navigateur peut signaler : ceux de Cloudflare Turnstile
 * (six chiffres, voir « Client-side errors » dans sa documentation), et deux
 * à nous — le script de Cloudflare qui ne se charge pas, la clé du site
 * absente du build. Rien d'autre : ce qui part vers le collecteur est
 * entièrement décidé ici, jamais par le texte qu'envoie le navigateur.
 */
const CODE_SIGNALABLE = /^(\d{6}|script|cle-absente)$/;

export class SignalementInscriptionDto {
  @IsString()
  @Matches(CODE_SIGNALABLE, { message: 'Code de signalement inconnu.' })
  code: string;
}

/** Ce que le code veut dire, pour qui lira l'alerte. */
function explication(code: string): string {
  if (code === '110200') {
    return "Domaine non autorisé : ajouter le domaine du site au widget dans Cloudflare › Turnstile › Hostname Management.";
  }
  if (code.startsWith('110')) return 'Erreur de configuration du widget dans Cloudflare › Turnstile.';
  if (code === 'script') return "Le script de Cloudflare ne s'est pas chargé (bloqueur de publicités ou réseau du visiteur).";
  if (code === 'cle-absente') return 'NEXT_PUBLIC_TURNSTILE_SITE_KEY absente du build du site (variables Vercel).';
  return 'Voir la liste des codes dans la documentation de Cloudflare Turnstile.';
}

/** Même code signalé deux fois en moins de dix minutes : la seconde n'apprend rien. */
const SILENCE_PAR_CODE_MS = 10 * 60_000;
/** Plafond toutes routes confondues : une rafale ne doit pas noyer le salon d'alertes. */
const PLAFOND_PAR_HEURE = 20;

/**
 * Le tri des signalements, à part du contrôleur pour se tester sans horloge réelle.
 * En mémoire : un seul serveur, et un redémarrage qui réarme le tri est sans gravité.
 */
export class TriDesSignalements {
  private readonly dernierEnvoi = new Map<string, number>();
  private envoisRecents: number[] = [];

  constructor(private readonly maintenant: () => number = Date.now) {}

  /** Vrai si ce signalement doit partir maintenant (et le compte comme parti). */
  accepter(code: string): boolean {
    const t = this.maintenant();
    this.envoisRecents = this.envoisRecents.filter((e) => t - e < 3_600_000);
    const dernier = this.dernierEnvoi.get(code);
    if (dernier !== undefined && t - dernier < SILENCE_PAR_CODE_MS) return false;
    if (this.envoisRecents.length >= PLAFOND_PAR_HEURE) return false;
    this.dernierEnvoi.set(code, t);
    this.envoisRecents.push(t);
    return true;
  }
}

/**
 * Ce que le navigateur d'un visiteur peut signaler.
 *
 * Le 07/11/2026, l'inscription était bloquée sans que personne le sache : la
 * case anti-robot n'autorisait que l'ancien domaine ignitux.vercel.app, le
 * bouton restait grisé sur ignitux.com, et aucune erreur n'atteignait le
 * serveur — elle restait dans le navigateur du visiteur. Cette route la fait
 * remonter.
 *
 * Publique par nécessité (la personne n'a pas encore de compte), donc tenue
 * court : un code connu ou rien, limitée par adresse, triée avant l'envoi.
 */
@ApiTags('app')
@Controller('signalements')
export class SignalementsController {
  private readonly logger = new Logger(SignalementsController.name);

  constructor(private readonly tri: TriDesSignalements) {}

  @Post('inscription')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  inscription(@Body() dto: SignalementInscriptionDto): void {
    const message = `Inscription bloquée : la vérification anti-robot a échoué dans le navigateur d'un visiteur (code ${dto.code}). ${explication(dto.code)}`;
    this.logger.warn(message);
    if (!this.tri.accepter(dto.code)) return;
    signalerErreur({
      reference: randomUUID().slice(0, 8),
      methode: 'NAVIGATEUR',
      chemin: '/signup',
      message,
      pile: null,
      utilisateurId: null,
      moment: new Date().toISOString(),
    });
  }
}
