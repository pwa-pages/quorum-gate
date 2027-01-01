import { DatePipe } from '@angular/common';
import { Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { RunStore, type AnalysisRun, type AnalysisRunItem } from '../run-store';
import { PlaygroundInspector } from './playground-inspector';
import { comparisonLabel, downloadText } from './playground-view';

const REFRESH_MS = 1000;

/** Analysis of exactly one recorded run. */
@Component({
  standalone: true,
  selector: 'app-playground-run',
  imports: [DatePipe, RouterLink, PlaygroundInspector],
  templateUrl: './playground-run.html',
  styleUrl: './playground-run.scss',
})
export class PlaygroundRun {
  private readonly store = inject(RunStore);
  private readonly route = inject(ActivatedRoute);
  private readonly title = inject(Title);
  readonly embeddedSelection = input<{ runId: string; requestId: string | null } | null>(null);
  readonly runId = computed(() => this.embeddedSelection()?.runId || this.route.snapshot.paramMap.get('runId') || '');
  readonly run = signal<AnalysisRun | undefined>(undefined);
  readonly loading = signal(true);
  readonly loadError = signal('');
  readonly selectedId = signal(this.route.snapshot.queryParamMap.get('request') ?? '');
  readonly selected = computed(() => {
    const items = this.run()?.items ?? [];
    return items.find((item) => item.testCase.id === this.selectedId()) ?? items[0];
  });
  private timer?: ReturnType<typeof setTimeout>;
  private destroyed = false;
  private generation = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.generation++;
      clearTimeout(this.timer);
    });
    effect(() => {
      const selection = this.embeddedSelection();
      const runId = this.runId();
      const requestId = selection
        ? selection.requestId ?? ''
        : this.route.snapshot.queryParamMap.get('request') ?? '';
      clearTimeout(this.timer);
      this.generation++;
      this.run.set(undefined);
      this.selectedId.set(requestId);
      this.loading.set(true);
      this.loadError.set('');
      void this.load(runId, this.generation);
    });
  }

  async load(runId = this.runId(), generation = this.generation): Promise<void> {
    let stored: AnalysisRun | undefined;
    try {
      stored = await this.store.get(runId);
    } catch {
      if (!this.destroyed && generation === this.generation) {
        this.loading.set(false);
        this.loadError.set('Unable to load this run from browser storage.');
      }
      return;
    }
    if (this.destroyed || generation !== this.generation) {
      return;
    }
    this.loadError.set('');
    const current = this.run();
    // Keep the same object unless the run progressed, so the view is not reset.
    if (stored && (stored.items.length !== current?.items.length || stored.complete !== current.complete)) {
      this.run.set(stored);
      const kind = stored.kind === 'production' ? 'Production' : 'Direct';
      if (!this.embeddedSelection()) {
        this.title.setTitle(`${kind} run ${new Date(stored.startedAt).toLocaleTimeString()} · ${stored.listener.name}`);
      }
    }
    this.loading.set(false);
    if (stored && !stored.complete) {
      this.timer = setTimeout(() => void this.load(runId, generation), REFRESH_MS);
    }
  }

  outcome(item: AnalysisRunItem): string {
    return item.production?.status ?? comparisonLabel(item.result?.status ?? 'not-executed');
  }

  providerNames(run: AnalysisRun): string {
    return run.providers.map((provider) => provider.name).join(', ');
  }

  exportRun(run: AnalysisRun): void {
    downloadText(`quorumgate-run-${run.id}.json`, JSON.stringify(run, null, 2));
  }
}
