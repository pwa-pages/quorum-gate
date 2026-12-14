import { Component, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { firstValueFrom, forkJoin, of } from 'rxjs';
import { LucideArrowLeft, LucideSave } from '@lucide/angular';
import type {
  BlockchainId,
  ListenerSummary,
  RpcListener,
} from '@quorum-gate/shared-types';
import { Blockchains } from '../blockchains';
import { PageState, errorMessage } from '../page-state';

@Component({
  standalone: true,
  selector: 'app-listener-editor',
  imports: [ReactiveFormsModule, LucideArrowLeft, LucideSave],
  templateUrl: './listener-editor.html',
})
export class ListenerEditor extends PageState {
  private readonly router = inject(Router);
  private readonly definitions = inject(Blockchains);
  private current?: ListenerSummary;
  protected readonly editingId = signal('');
  protected readonly ready = signal(false);
  protected readonly blockchains = signal<
    Array<{ id: string; name: string; methods: string[] }>
  >([]);
  protected readonly listenerForm = new FormGroup({
    name: new FormControl('', { nonNullable: true }),
    slug: new FormControl('', { nonNullable: true }),
    blockchain: new FormControl<BlockchainId>('bsc', { nonNullable: true }),
    enabled: new FormControl(false, { nonNullable: true }),
    quorum: new FormControl<number | null>(1),
    timeoutMs: new FormControl<number | null>(10000),
    diagnosticResponses: new FormControl(false, { nonNullable: true }),
  });

  constructor() {
    super();
    this.load(
      (params) =>
        forkJoin({
          blockchains: this.definitions.get(),
          listeners: params.has('listenerId') ? this.api.listeners() : of([]),
        }),
      ({ blockchains, listeners }, params) => {
        const id = params.get('listenerId') ?? '';
        this.editingId.set(id);
        this.blockchains.set(blockchains);
        this.current = listeners.find((listener) => listener.id === id);
        if (id && !this.current) {
          this.error.set('The requested listener was not found.');
          return;
        }
        this.listenerForm.reset(
          this.current
            ? {
                name: this.current.name,
                slug: this.current.slug,
                blockchain: this.current.blockchain,
                enabled: this.current.enabled,
                quorum: this.current.quorum,
                timeoutMs: this.current.timeoutMs,
                diagnosticResponses: this.current.diagnosticResponses ?? false,
              }
            : {
                name: '',
                slug: '',
                blockchain: 'bsc',
                enabled: false,
                quorum: 1,
                timeoutMs: 10000,
                diagnosticResponses: false,
              },
        );
        this.ready.set(true);
      },
      false,
      () => {
        this.current = undefined;
        this.ready.set(false);
        this.editingId.set(
          this.route.snapshot.paramMap.get('listenerId') ?? '',
        );
      },
    );
  }
  protected cancelListenerEdit(): void {
    void this.router.navigate(['/']);
  }
  protected async saveListener(): Promise<void> {
    if (this.busy()) {return;}
    const id = this.editingId();
    if (id && !this.current) {
      this.error.set(
        'This listener no longer exists. Cancel and refresh the listener list.',
      );
      return;
    }
    this.busy.set(true);
    this.error.set('');
    const context = this.currentContext();
    const form = this.listenerForm.getRawValue();
    try {
      const current = id
        ? (await firstValueFrom(this.api.listeners())).find(
            (listener) => listener.id === id,
          )
        : undefined;
      if (!this.isCurrent(context)) {return;}
      if (id && !current) {
        this.error.set(
          'This listener no longer exists. Cancel and refresh the listener list.',
        );
        return;
      }
      const payload: RpcListener = {
        id: id || crypto.randomUUID(),
        ...form,
        quorum: form.quorum ?? 0,
        timeoutMs: form.timeoutMs ?? 0,
        endpoints:
          current?.endpoints.map((endpoint) => ({ ...endpoint })) ?? [],
      };
      await firstValueFrom(
        id
          ? this.api.updateListener(id, payload)
          : this.api.createListener(payload),
      );
      if (!this.isCurrent(context)) {return;}
      if (!(await this.router.navigate(['/'])))
        {this.error.set(
          'Listener saved, but navigation back to the listeners was cancelled.',
        );}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    } finally {
      if (this.isCurrent(context)) {this.busy.set(false);}
    }
  }
}
