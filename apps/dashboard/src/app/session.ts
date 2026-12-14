import { Injectable, inject, signal } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { GatewayApi } from './gateway-api';

@Injectable({ providedIn: 'root' })
export class Session {
  private readonly api = inject(GatewayApi);
  private readonly changes = new BehaviorSubject(
    sessionStorage.getItem('quorumgate-api-token') ?? '',
  );
  readonly token = signal(this.changes.value);
  readonly tokenChanges = this.changes.asObservable();

  constructor() {
    this.api.token = this.changes.value;
  }

  connect(token: string): void {
    this.api.token = token;
    sessionStorage.setItem('quorumgate-api-token', token);
    this.token.set(token);
    this.changes.next(token);
  }
}
