import { Component, computed, input, linkedSignal, output } from '@angular/core';
import { normalizationChanged } from './playground-json';
import { PlaygroundJsonViewer } from './playground-json-viewer';
import { formatDuration, formatSize } from './playground-view';

export interface ResponseRow {
  id: string;
  name: string;
  httpStatus?: number;
  status: string;
  failed: boolean;
  durationMs?: number;
  size?: number;
  group: string;
  body: string;
  normalized?: string;
  errors: string[];
  /** The body exceeded a response size limit. */
  limited: boolean;
  /** Why there is no body, when it is not a size limit. */
  missing?: string;
}

@Component({
  standalone: true,
  selector: 'app-playground-responses',
  imports: [PlaygroundJsonViewer],
  template: `
    <table class="compact-table provider-overview">
      <thead><tr><th>Provider</th><th>HTTP</th><th>Outcome</th><th>Time</th><th>Size</th><th title="Providers with the same letter returned equal comparison documents">Agreement</th></tr></thead>
      <tbody>
        @for (row of rows(); track row.id) {
          <tr [class.active]="row.id === selected()?.id">
            <td><button type="button" class="link provider-select" [attr.aria-pressed]="row.id === selected()?.id" (click)="providerSelected.emit(row.id)">{{ row.name }}</button></td>
            <td>{{ row.httpStatus ?? '—' }}</td>
            <td [class.bad]="row.failed">{{ row.status }}</td>
            <td>{{ formatDuration(row.durationMs) }}</td>
            <td>{{ formatSize(row.size) }}</td>
            <td>{{ row.group || '—' }}</td>
          </tr>
        }
      </tbody>
    </table>
    @if (selected(); as row) {
      <div class="response-body">
        <h4>{{ row.name }} · response body</h4>
        @for (error of row.errors; track $index) {<p class="bad">{{ error }}</p>}
        @if (row.limited) {
          <p class="warning">Incomplete: the response exceeded the configured response size limit and its body was not retained.</p>
        }
        @if (row.body) {
          @if (changed()) {
            <div class="segmented" role="group" aria-label="Response version">
              <button type="button" [class.active]="!normalized()" (click)="normalized.set(false)">Original</button>
              <button type="button" [class.active]="normalized()" (click)="normalized.set(true)">Normalized</button>
            </div>
          }
          <app-playground-json-viewer
            [text]="(normalized() ? row.normalized : row.body) ?? ''"
            [focusPath]="focusPath()"
            [fileName]="filePrefix() + '-' + row.id + (normalized() ? '-normalized' : '') + '.json'" />
        } @else if (!row.limited) {
          <p class="muted">{{ row.missing ?? 'No response body was received.' }}</p>
        }
      </div>
    }
  `,
})
export class PlaygroundResponses {
  readonly rows = input.required<ResponseRow[]>();
  readonly providerId = input('');
  readonly focusPath = input('');
  readonly filePrefix = input('response');
  readonly providerSelected = output<string>();
  protected readonly formatDuration = formatDuration;
  protected readonly formatSize = formatSize;
  protected readonly selected = computed(
    () => this.rows().find((row) => row.id === this.providerId()) ?? (this.rows()[0] as ResponseRow | undefined),
  );
  protected readonly changed = computed(() => {
    const row = this.selected();
    return Boolean(row && normalizationChanged(row.body, row.normalized));
  });
  protected readonly normalized = linkedSignal(() => {
    this.selected();
    return false;
  });
}
