import { UpperCasePipe } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  LucideClock,
  LucideCopy,
  LucidePencil,
  LucidePlus,
  LucidePower,
  LucideSettings2,
  LucideTrash,
} from '@lucide/angular';
import type { ListenerSummary } from '@quorum-gate/shared-types';
import { PageState, errorMessage } from '../page-state';

@Component({
  standalone: true,
  selector: 'app-listener-list',
  imports: [
    UpperCasePipe,
    RouterLink,
    LucideClock,
    LucideCopy,
    LucidePencil,
    LucidePlus,
    LucidePower,
    LucideSettings2,
    LucideTrash,
  ],
  templateUrl: './listener-list.html',
})
export class ListenerList extends PageState {
  private readonly router = inject(Router);
  protected readonly listeners = signal<ListenerSummary[]>([]);
  protected readonly loaded = signal(false);

  constructor() {
    super();
    this.load(
      () => this.api.listeners(),
      (listeners) => {
        this.listeners.set(listeners);
        this.loaded.set(true);
      },
      true,
      () => {
        this.listeners.set([]);
        this.loaded.set(false);
      },
    );
  }

  protected openListener(
    listener: ListenerSummary,
    view: 'manage' | 'history',
  ): void {
    void this.router.navigate(
      view === 'history'
        ? ['/listeners', listener.id, 'history']
        : ['/listeners', listener.id],
    );
  }
  protected newListener(): void {
    void this.router.navigate(['/listeners/new']);
  }
  protected editListener(listener: ListenerSummary): void {
    void this.router.navigate(['/listeners', listener.id, 'edit']);
  }
  protected async removeListener(listener: ListenerSummary): Promise<void> {
    if (!confirm(`Delete listener “${listener.name}” and its endpoints?`))
      {return;}
    const context = this.currentContext();
    try {
      await firstValueFrom(this.api.deleteListener(listener.id));
      if (this.isCurrent(context)) {this.refresh();}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    }
  }
  protected async toggleListener(listener: ListenerSummary): Promise<void> {
    const context = this.currentContext();
    try {
      await firstValueFrom(
        this.api.setListenerEnabled(listener.id, !listener.enabled),
      );
      if (this.isCurrent(context)) {this.refresh();}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    }
  }
  protected async copyUrl(listener: ListenerSummary): Promise<void> {
    try {
      await navigator.clipboard.writeText(
        `${location.origin}/${listener.blockchain === 'ergo' ? 'rest' : 'rpc'}/${listener.slug}`,
      );
    } catch (error) {
      this.error.set(errorMessage(error));
    }
  }
}
