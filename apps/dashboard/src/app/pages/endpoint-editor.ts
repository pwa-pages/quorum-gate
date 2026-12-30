import { Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { LucideArrowLeft, LucideSave } from '@lucide/angular';
import type {
  ListenerSummary,
  UpstreamEndpoint,
} from '@quorum-gate/shared-types';
import { PageState, errorMessage } from '../page-state';

type AuthType = 'none' | 'bearer' | 'basic' | 'api-key';
@Component({
  standalone: true,
  selector: 'app-endpoint-editor',
  imports: [ReactiveFormsModule, RouterLink, LucideArrowLeft, LucideSave],
  templateUrl: './endpoint-editor.html',
})
export class EndpointEditor extends PageState {
  private readonly router = inject(Router);
  private readonly params = toSignal(this.route.paramMap);
  private original?: UpstreamEndpoint;
  protected readonly listeners = signal<ListenerSummary[]>([]);
  protected readonly selectedListener = computed(() =>
    this.listeners().find(
      (item) => item.id === this.params()?.get('listenerId'),
    ),
  );
  protected readonly endpointId = computed(
    () => this.params()?.get('endpointId') ?? '',
  );
  protected readonly routeEndpointMissing = signal(false);
  protected readonly savingEndpoint = signal(false);
  protected readonly endpointForm = new FormGroup({
    name: new FormControl('', { nonNullable: true }),
    url: new FormControl('', { nonNullable: true }),
    enabled: new FormControl(false, { nonNullable: true }),
    transactionSubmissionEnabled: new FormControl(false, { nonNullable: true }),
    authType: new FormControl<AuthType>('none', { nonNullable: true }),
    token: new FormControl('', { nonNullable: true }),
    username: new FormControl('', { nonNullable: true }),
    password: new FormControl('', { nonNullable: true }),
  });
  constructor() {
    super();
    this.load(
      () => this.api.listeners(),
      (listeners, params) => {
        this.listeners.set(listeners);
        this.original = undefined;
        this.routeEndpointMissing.set(false);
        const listener = listeners.find(
          (item) => item.id === params.get('listenerId'),
        );
        if (!listener) {
          this.error.set('The requested listener was not found.');
          return;
        }
        const id = params.get('endpointId');
        this.original = listener.endpoints.find((item) => item.id === id);
        if (id && !this.original) {
          this.routeEndpointMissing.set(true);
          this.error.set('The requested endpoint was not found.');
          return;
        }
        this.endpointForm.reset({
          name: this.original?.name ?? '',
          url: this.original?.url ?? '',
          enabled: this.original?.enabled ?? false,
          transactionSubmissionEnabled:
            this.original?.transactionSubmissionEnabled ?? false,
          authType: this.original?.authenticationType ?? 'none',
          token: '',
          username: '',
          password: '',
        });
      },
      false,
      () => {
        this.listeners.set([]);
        this.original = undefined;
        this.routeEndpointMissing.set(false);
        this.savingEndpoint.set(false);
        this.endpointForm.reset();
      },
    );
  }
  protected showListenerList(): void {
    void this.router.navigate(['/']);
  }
  protected backToListener(listener: ListenerSummary): void {
    void this.router.navigate(['/listeners', listener.id]);
  }
  protected async saveEndpoint(): Promise<void> {
    if (this.savingEndpoint()) {return;}
    const listener = this.selectedListener();
    if (!listener || this.routeEndpointMissing()) {return;}
    const {
      name,
      url,
      enabled,
      transactionSubmissionEnabled,
      authType,
      token,
      username,
      password,
    } =
      this.endpointForm.getRawValue();
    const id = this.endpointId();
    const payload: UpstreamEndpoint & { clearAuthentication?: boolean } = {
      ...this.original,
      id: id || crypto.randomUUID(),
      name,
      url,
      enabled,
      ...(listener.blockchain === 'ergo'
        ? { transactionSubmissionEnabled }
        : {}),
    };
    if (authType === 'bearer') {
      if (token) {payload.authentication = { type: 'bearer', token };}
      else if (this.original?.authenticationType !== 'bearer') {
        this.error.set('Enter the bearer token for this endpoint.');
        return;
      }
    } else if (authType === 'basic') {
      if (username || password) {
        if (!username || !password) {
          this.error.set('Both basic-auth username and password are required.');
          return;
        }
        payload.authentication = { type: 'basic', username, password };
      } else if (this.original?.authenticationType !== 'basic') {
        this.error.set('Enter the basic-auth username and password.');
        return;
      }
    } else if (authType === 'api-key') {
      if (token) {
        payload.authentication = { type: 'api-key', token };
      } else if (this.original?.authenticationType !== 'api-key') {
        this.error.set('Enter the Ergo API key for this endpoint.');
        return;
      }
    } else if (this.original?.authenticationConfigured)
      {payload.clearAuthentication = true;}
    this.error.set('');
    this.savingEndpoint.set(true);
    const context = this.currentContext();
    try {
      await firstValueFrom(
        id
          ? this.api.updateEndpoint(listener.id, id, payload)
          : this.api.addEndpoint(listener.id, payload),
      );
      if (!this.isCurrent(context)) {return;}
      if (!(await this.router.navigate(['/listeners', listener.id])))
        {this.error.set(
          'Endpoint saved, but navigation back to the listener was cancelled.',
        );}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    } finally {
      if (this.isCurrent(context)) {this.savingEndpoint.set(false);}
    }
  }
}
