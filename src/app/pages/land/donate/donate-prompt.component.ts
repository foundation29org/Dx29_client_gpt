import { Component, OnDestroy, OnInit, ChangeDetectionStrategy } from '@angular/core';
import { Subscription } from 'rxjs';
import { AnalyticsService } from 'app/shared/services/analytics.service';
import { BrandingService } from 'app/shared/services/branding.service';
import { DonatePromptService, DonatePromptTrigger } from 'app/shared/services/donate-prompt.service';

/** Tiempo que el aviso sigue en pantalla si nadie lo toca. */
const AUTO_HIDE_MS = 30000;

/**
 * Aviso de donación de la pantalla de resultados: una tarjeta fija en una esquina,
 * que no bloquea nada. Cuándo sale lo decide DonatePromptService.
 */
@Component({
  selector: 'app-donate-prompt',
  templateUrl: './donate-prompt.component.html',
  styleUrls: ['./donate-prompt.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false
})
export class DonatePromptComponent implements OnInit, OnDestroy {
  trigger: DonatePromptTrigger | null = null;
  donateUrl = '/donate';

  private subscription = new Subscription();
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private donatePromptService: DonatePromptService,
    private brandingService: BrandingService,
    private analyticsService: AnalyticsService
  ) {}

  ngOnInit(): void {
    this.subscription.add(this.donatePromptService.active$.subscribe((trigger) => {
      this.trigger = trigger;
      this.stopAutoHide();
      if (trigger) {
        this.donateUrl = this.brandingService.getDonateUrl(trigger) || '/donate';
        // event_label es lo único que llega a GA4: lleva qué acción lo provocó
        this.analyticsService.trackEvent('Donate prompt - shown', { trigger, event_label: trigger });
        this.startAutoHide();
      }
    }));
  }

  ngOnDestroy(): void {
    this.stopAutoHide();
    this.subscription.unsubscribe();
    this.donatePromptService.cancel();
  }

  accept(): void {
    this.analyticsService.trackEvent('Donate prompt - click', { trigger: this.trigger, event_label: this.trigger });
    this.donatePromptService.accept();
  }

  dismiss(): void {
    this.analyticsService.trackEvent('Donate prompt - dismiss', { trigger: this.trigger, event_label: this.trigger });
    this.donatePromptService.dismiss();
  }

  /** Mientras el usuario lo mira o lo tiene enfocado no se esconde solo. */
  stopAutoHide(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  startAutoHide(): void {
    this.stopAutoHide();
    this.hideTimer = setTimeout(() => this.donatePromptService.dismiss(), AUTO_HIDE_MS);
  }
}
