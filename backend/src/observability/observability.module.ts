import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module.js';
import { ReadinessController } from './readiness.controller.js';
import { ReadinessService } from './readiness.service.js';
import { SignalementsController, TriDesSignalements } from './signalements.controller.js';

/**
 * Ce qui permet de savoir, depuis l'extérieur, si ce serveur va bien.
 *
 * Le filtre d'exception n'est pas déclaré ici mais posé globalement dans
 * `main.ts` : un filtre fourni par un module ne couvre pas les erreurs
 * levées avant que l'injection de dépendances n'ait abouti, ce qui est
 * précisément le moment où l'on a le plus besoin de lui.
 */
@Module({
  imports: [MailModule],
  controllers: [ReadinessController, SignalementsController],
  // Une seule instance : le tri des signalements garde en mémoire ce qui est déjà parti.
  providers: [ReadinessService, { provide: TriDesSignalements, useValue: new TriDesSignalements() }],
  exports: [ReadinessService],
})
export class ObservabilityModule {}
