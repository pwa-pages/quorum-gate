import {
  afterRenderEffect,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';
import { JSON_CHILD_LIMIT, jsonLines, parseJson, type JsonLine } from './playground-json';
import { copyText, downloadText } from './playground-view';

@Component({
  standalone: true,
  selector: 'app-playground-json-viewer',
  template: `
    <div class="viewer-toolbar">
      @if (root()) {
        <button type="button" class="link" (click)="raw.set(!raw())">{{ raw() ? 'Tree view' : 'Original text' }}</button>
      } @else {
        <span class="muted">Not JSON; shown as received.</span>
      }
      <button type="button" class="link" (click)="copy()">Copy</button>
      @if (fileName()) {
        <button type="button" class="link" (click)="download()">Download</button>
      }
    </div>
    @if (!root() || raw()) {
      <pre class="json-viewer">{{ text() }}</pre>
    } @else {
      <div class="json-viewer">
        @for (line of lines(); track line.kind + line.path) {
          <div class="json-line" [class.focus]="line.path === focusPath() && line.kind !== 'more'" [style.padding-left.ch]="line.depth * 2">
            @if (line.kind === 'more') {
              <button type="button" class="link" (click)="showMore(line.path)">{{ line.text }}</button>
            } @else {
              @if (line.kind === 'object' || line.kind === 'array') {
                <button type="button" class="json-toggle" [attr.aria-expanded]="line.open" (click)="toggle(line)">{{ line.open ? '▾' : '▸' }}</button>
              } @else {
                <span class="json-toggle"></span>
              }
              @if (line.label !== '') {<span class="json-key">{{ line.label }}: </span>}<span [class]="'json-' + line.kind">{{ line.text }}</span>
            }
          </div>
        }
      </div>
    }
  `,
})
export class PlaygroundJsonViewer {
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);
  readonly text = input.required<string>();
  readonly focusPath = input('');
  readonly fileName = input('');
  protected readonly raw = signal(false);
  protected readonly root = computed(() => parseJson(this.text()));
  private readonly toggled = linkedSignal(() => {
    this.text();
    this.focusPath();
    return new Map<string, boolean>();
  });
  private readonly limits = linkedSignal(() => {
    this.text();
    return new Map<string, number>();
  });
  protected readonly lines = computed(() => {
    const root = this.root();
    return root
      ? jsonLines(root, this.text(), this.toggled(), this.limits(), this.focusPath())
      : [];
  });

  constructor() {
    afterRenderEffect(() => {
      this.text();
      if (this.focusPath()) {
        this.host.nativeElement.querySelector('.focus')?.scrollIntoView?.({ block: 'nearest' });
      }
    });
  }

  protected toggle(line: JsonLine): void {
    this.toggled.update((state) => new Map(state).set(line.path, !line.open));
  }

  protected showMore(path: string): void {
    this.limits.update((state) =>
      new Map(state).set(path, (state.get(path) ?? JSON_CHILD_LIMIT) + JSON_CHILD_LIMIT),
    );
  }

  protected copy(): void {
    copyText(this.text());
  }

  protected download(): void {
    downloadText(this.fileName(), this.text());
  }
}
