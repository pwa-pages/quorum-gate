import { Component, computed, input, linkedSignal, output, signal } from '@angular/core';
import type { ExecutionResult, JsonDifference } from '../playground-session';
import { extractJsonValue } from './playground-json';
import { PlaygroundJsonViewer } from './playground-json-viewer';
import { providerName } from './playground-view';

const PREVIEW_LENGTH = 120;

function valueType(value: string): string {
  if (value.startsWith('"')) {
    return 'string';
  }
  if (value === '{…}') {
    return 'object';
  }
  if (value === '[…]') {
    return 'array';
  }
  if (value === 'true' || value === 'false') {
    return 'boolean';
  }
  return value === 'null' ? 'null' : 'number';
}

function differenceKind(difference: JsonDifference): 'missing' | 'type' | 'value' {
  const values = Object.values(difference.values);
  if (values.includes('(missing)')) {
    return 'missing';
  }
  const isJsonPath = difference.path === '$' || difference.path.startsWith('$[');
  return isJsonPath && new Set(values.map(valueType)).size > 1 ? 'type' : 'value';
}

@Component({
  standalone: true,
  selector: 'app-playground-differences',
  imports: [PlaygroundJsonViewer],
  template: `
    <div class="facts">
      <span><strong>{{ counts().raw }}</strong> raw</span>
      <span><strong>{{ counts().resolved }}</strong> resolved by normalization</span>
      <span><strong>{{ counts().remaining }}</strong> remaining</span>
      @if (switchable()) {
        <span class="segmented" role="group" aria-label="Difference view">
          <button type="button" [class.active]="view() === 'remaining'" (click)="view.set('remaining')">Normalized</button>
          <button type="button" [class.active]="view() === 'raw'" (click)="view.set('raw')">Raw</button>
        </span>
      }
    </div>
    @if (result().rawDifferences.truncated || result().normalizedDifferences.truncated) {
      <p class="warning">Comparison reached its inspection limit: counts marked ≥ are lower bounds, the resolved count is approximate and differences may be missing below.</p>
    }
    @if (result().normalizationRules.length) {
      <p class="muted">Applied production normalization rules: @for (rule of rules(); track $index) {<code>{{ rule }}</code> }</p>
    }
    @if (notCompared()) {<p class="muted">Not compared: {{ notCompared() }}</p>}
    @if (rows().length === 0) {
      <p class="muted">No structural JSON differences {{ view() === 'raw' ? 'between' : 'remain between' }} compared responses.</p>
    } @else {
      <table class="compact-table difference-table">
        <thead><tr><th class="path-column">Field path</th><th class="kind-column">Kind</th><th>Values by provider</th></tr></thead>
        <tbody>
          @for (row of rows(); track row.path) {
            <tr>
              <td><code>{{ row.path }}</code>@if (row.resolved) { <span class="tag">normalized</span>}</td>
              <td><span class="tag" [attr.data-kind]="row.kind">{{ row.kind }}</span></td>
              <td>
                @for (value of row.values; track value.key) {
                  <div class="difference-value">
                    <code>{{ value.preview }}</code>
                    @for (id of value.providerIds; track id) {
                      <button type="button" class="link" title="Show in provider response" (click)="openResponse.emit({ providerId: id, path: row.path })">{{ name(id) }}</button>
                    }
                    <button type="button" class="link inspect" (click)="toggle(row.path + value.key)">{{ opened() === row.path + value.key ? 'Hide' : 'Inspect' }}</button>
                    @if (opened() === row.path + value.key) {
                      <app-playground-json-viewer [text]="fullValue(row.path, value)" />
                    }
                  </div>
                }
              </td>
            </tr>
          }
        </tbody>
      </table>
    }
  `,
})
export class PlaygroundDifferences {
  readonly result = input.required<ExecutionResult>();
  readonly openResponse = output<{ providerId: string; path: string }>();
  protected readonly view = linkedSignal<'raw' | 'remaining'>(() =>
    this.result().normalizedDifferences.differences.length === 0 &&
    this.result().rawDifferences.differences.length > 0
      ? 'raw'
      : 'remaining',
  );
  protected readonly opened = signal('');
  protected readonly switchable = computed(() => {
    const result = this.result();
    return result.resolvedDifferences.length > 0 || result.normalizationRules.length > 0;
  });
  protected readonly counts = computed(() => {
    const { rawDifferences, normalizedDifferences, resolvedDifferences } = this.result();
    const bounded = (count: number, truncated: boolean) => `${truncated ? '≥ ' : ''}${count}`;
    const approximate = rawDifferences.truncated || normalizedDifferences.truncated;
    return {
      raw: bounded(rawDifferences.differences.length, rawDifferences.truncated),
      resolved: `${approximate ? '≈ ' : ''}${resolvedDifferences.length}`,
      remaining: bounded(normalizedDifferences.differences.length, normalizedDifferences.truncated),
    };
  });
  protected readonly rules = computed(() =>
    this.result().normalizationRules.map((rule) => {
      const item = rule as { path?: unknown[]; replacement?: unknown };
      return Array.isArray(item.path)
        ? `${item.path.join('.')} ${item.replacement === undefined ? 'removed' : 'replaced'}`
        : JSON.stringify(rule);
    }),
  );
  protected readonly notCompared = computed(() =>
    this.result().providerOutcomes
      .filter((item) => item.status !== 'success' && item.status !== 'null-result')
      .map((item) => `${this.name(item.providerId)} (${item.status})`)
      .join(', '),
  );
  protected readonly rows = computed(() => {
    const result = this.result();
    const source = this.view() === 'raw' ? result.rawDifferences : result.normalizedDifferences;
    const resolved = new Set(result.resolvedDifferences.map((item) => item.path));
    return source.differences.map((difference) => {
      const groups = new Map<string, { key: string; value: string; preview: string; providerIds: string[] }>();
      for (const [providerId, value] of Object.entries(difference.values)) {
        // Container placeholders do not prove equality, so they stay per provider.
        const key = value === '{…}' || value === '[…]' ? `${providerId}:${value}` : value;
        const group = groups.get(key) ?? {
          key,
          value,
          preview: value.length > PREVIEW_LENGTH ? `${value.slice(0, PREVIEW_LENGTH)}… (${value.length} characters)` : value,
          providerIds: [],
        };
        group.providerIds.push(providerId);
        groups.set(key, group);
      }
      return {
        path: difference.path,
        kind: differenceKind(difference),
        resolved: this.view() === 'raw' && resolved.has(difference.path),
        values: [...groups.values()],
      };
    });
  });

  protected name(providerId: string): string {
    return providerName(this.result(), providerId);
  }

  protected toggle(key: string): void {
    this.opened.update((current) => (current === key ? '' : key));
  }

  protected fullValue(path: string, value: { value: string; providerIds: string[] }): string {
    if (value.value !== '{…}' && value.value !== '[…]') {
      return value.value;
    }
    const outcome = this.result().providerOutcomes.find(
      (item) => item.providerId === value.providerIds[0],
    );
    const normalized = this.view() === 'remaining' ? outcome?.normalizedResponse : undefined;
    return (
      (normalized ? extractJsonValue(normalized, path) : undefined) ??
      extractJsonValue(outcome?.rawResponse ?? '', path) ??
      value.value
    );
  }
}
