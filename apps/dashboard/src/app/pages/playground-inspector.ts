import { Component, computed, input, linkedSignal, ViewEncapsulation } from '@angular/core';
import type { AnalysisRun, AnalysisRunItem } from '../run-store';
import type { PlaygroundTestCase, ProductionTestResult } from '../playground-session';
import { PlaygroundDifferences } from './playground-differences';
import { PlaygroundJsonViewer } from './playground-json-viewer';
import { directResponseRows, productionResponseRows } from './playground-response-rows';
import { PlaygroundResponses } from './playground-responses';
import {
  buildCurl,
  comparisonLabel,
  copyText,
  evaluateQuorum,
  formatDuration,
  formatSize,
  groupLabel,
  providerName,
  structuralGroups,
  type InspectorTab,
} from './playground-view';

const TABS: Array<{ id: InspectorTab; label: string }> = [
  { id: 'responses', label: 'Responses' },
  { id: 'request', label: 'Request' },
  { id: 'differences', label: 'Differences' },
  { id: 'consensus', label: 'Consensus' },
];

/** Read-only view of one request within a recorded run. */
@Component({
  standalone: true,
  selector: 'app-playground-inspector',
  encapsulation: ViewEncapsulation.None,
  imports: [PlaygroundDifferences, PlaygroundJsonViewer, PlaygroundResponses],
  templateUrl: './playground-inspector.html',
  styleUrls: ['./playground-inspector.scss', './playground-status.scss'],
})
export class PlaygroundInspector {
  readonly run = input.required<AnalysisRun>();
  readonly item = input.required<AnalysisRunItem>();

  private readonly requestId = computed(() => this.item().testCase.id);
  readonly tab = linkedSignal<string, InspectorTab>({ source: this.requestId, computation: () => 'responses' });
  readonly providerId = linkedSignal({ source: this.requestId, computation: () => '' });
  readonly focusPath = linkedSignal({ source: this.requestId, computation: () => '' });
  /** Local what-if selection; the recorded run is not changed. */
  readonly quorum = linkedSignal({ source: () => this.run().quorum, computation: (quorum) => quorum });

  protected readonly result = computed(() => this.item().result);
  protected readonly production = computed(() => this.item().production);
  protected readonly rest = computed(() => this.run().listener.blockchain === 'ergo');
  protected readonly tabs = computed(() =>
    this.run().kind === 'production' ? TABS.filter((tab) => tab.id !== 'differences') : TABS,
  );
  protected readonly groups = computed(() => {
    const result = this.result();
    return result ? structuralGroups(result.providerOutcomes) : [];
  });
  protected readonly rows = computed(() => {
    const result = this.result();
    const production = this.production();
    if (production) {
      return productionResponseRows(production);
    }
    return result ? directResponseRows(result) : [];
  });
  protected readonly evaluation = computed(() => {
    const result = this.result();
    return result ? evaluateQuorum(result, this.quorum()) : undefined;
  });
  protected readonly decisions = computed(() => {
    const evaluations = this.result()?.consensusEvaluations;
    return evaluations?.status === 'evaluated' ? evaluations.decisions : [];
  });

  protected readonly comparisonLabel = comparisonLabel;
  protected readonly formatDuration = formatDuration;
  protected readonly formatSize = formatSize;
  protected readonly groupLabel = groupLabel;

  showResponse(providerId: string, path = ''): void {
    this.providerId.set(providerId);
    this.focusPath.set(path);
    this.tab.set('responses');
  }

  selectProvider(providerId: string): void {
    this.providerId.set(providerId);
    this.focusPath.set('');
  }

  protected name(providerId: string): string {
    const result = this.result();
    return result
      ? providerName(result, providerId)
      : (this.production()?.analysis?.providers.find((item) => item.endpointId === providerId)?.endpointName || providerId);
  }

  protected names(providerIds: string[]): string {
    return providerIds.map((id) => this.name(id)).join(', ');
  }

  protected heightRows(diagnostics: Record<string, unknown>) {
    const record = (key: string) => (diagnostics[key] ?? {}) as Record<string, string>;
    const list = (key: string) => (diagnostics[key] ?? []) as string[];
    const heights = record('reportedHeights');
    const deficits = record('heightDeficits');
    const selected = this.evaluation();
    const selectedId = selected?.status === 'evaluated' ? selected.endpointId : undefined;
    return this.result()?.selectedProviders.map(({ id }) => {
      let role = 'no height';
      if (id === selectedId) {
        role = 'selected';
      } else if (list('includedEndpoints').includes(id)) {
        role = 'within tolerance';
      } else if (list('excludedEndpoints').includes(id)) {
        role = 'excluded';
      } else if (list('invalidEndpoints').includes(id)) {
        role = 'invalid';
      } else if (heights[id] !== undefined) {
        role = 'reported';
      }
      return { id, height: heights[id] ?? '—', deficit: deficits[id] ?? '—', role };
    });
  }

  protected json(value: unknown): string {
    return JSON.stringify(value, null, 2);
  }

  protected entries(value: unknown): Array<[string, string]> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      : [];
  }

  protected diagnosticNames(value: unknown): string {
    return Array.isArray(value) ? this.names(value.filter((id): id is string => typeof id === 'string')) : '';
  }

  protected operationPath(method: string): string {
    return method.slice(method.indexOf(' ') + 1);
  }

  protected httpMethod(method: string): string {
    return method.split(' ')[0];
  }

  protected productionRequestLine(production: ProductionTestResult): string {
    return production.listener.blockchain === 'ergo'
      ? `${this.httpMethod(production.request.method)} ${production.executedPath ?? '(path not reported)'}`
      : `POST ${production.executedPath ?? `/rpc/${production.listener.slug}`}`;
  }

  protected copyRequest(request: PlaygroundTestCase['request']): void {
    copyText(this.json(request));
  }

  protected copyCurl(request: PlaygroundTestCase['request']): void {
    const curl = buildCurl(this.run().listener, this.item().testCase, request);
    if ('command' in curl) {
      copyText(curl.command);
    }
  }

  protected moveTab(event: KeyboardEvent): void {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) {
      return;
    }
    event.preventDefault();
    const tabs = this.tabs();
    const index = tabs.findIndex((item) => item.id === this.tab());
    const next = (index + step + tabs.length) % tabs.length;
    this.tab.set(tabs[next].id);
    (event.currentTarget as HTMLElement).parentElement?.querySelectorAll('button')[next]?.focus();
  }
}
