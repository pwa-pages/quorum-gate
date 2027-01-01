import { Component, computed, input } from '@angular/core';
import { applyEdits, createScanner, format } from 'jsonc-parser';

// jsonc-parser exposes these scanner kinds as an ambient const enum, which
// cannot be referenced by Angular's isolated-modules compilation.
const scannerKind = { null: 7, true: 8, false: 9, string: 10, number: 11, eof: 17 };

@Component({
  selector: 'app-history-json',
  standalone: true,
  template: '<pre class="history-json"><code>@for (token of tokens(); track $index) {<span [class]="token.kind">{{ token.text }}</span>}</code></pre>',
  styles: [`
    .history-json { max-width: 100%; max-height: 24rem; overflow: auto; padding: 12px; background: #f7f9fa; text-align: left; }
    .key { color: #275b83; }
    .string { color: #287044; }
    .number, .literal { color: #854d82; }
  `],
})
export class HistoryJson {
  readonly value = input.required<string>();
  protected readonly tokens = computed(() => {
    const value = this.value();
    const text = applyEdits(value, format(value, undefined, { insertSpaces: true, tabSize: 2 }));
    const scanner = createScanner(text);
    const tokens: Array<{ text: string; kind: string }> = [];
    for (let token = scanner.scan(); token !== scannerKind.eof; token = scanner.scan()) {
      const start = scanner.getTokenOffset();
      const end = start + scanner.getTokenLength();
      let kind = '';
      if (token === scannerKind.string) {
        kind = /^\s*:/.test(text.slice(end)) ? 'key' : 'string';
      } else if (token === scannerKind.number) {
        kind = 'number';
      } else if (token === scannerKind.true || token === scannerKind.false || token === scannerKind.null) {
        kind = 'literal';
      }
      tokens.push({ text: text.slice(start, end), kind });
    }
    return tokens;
  });
}
