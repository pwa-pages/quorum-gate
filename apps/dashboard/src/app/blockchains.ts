import { Injectable, inject } from '@angular/core';
import { Observable, shareReplay } from 'rxjs';
import { GatewayApi } from './gateway-api';
import { Session } from './session';

type Blockchain = { id: string; name: string; methods: string[] };

@Injectable({ providedIn: 'root' })
export class Blockchains {
  private readonly api = inject(GatewayApi);
  private readonly session = inject(Session);
  private token = '';
  private definitions?: Observable<Blockchain[]>;

  get(): Observable<Blockchain[]> {
    if (!this.definitions || this.token !== this.session.token()) {
      this.token = this.session.token();
      this.definitions = this.api.blockchains().pipe(shareReplay(1));
    }
    return this.definitions;
  }
}
