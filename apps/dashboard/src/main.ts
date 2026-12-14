import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

const bootstrapStartedAt = performance.now();
console.info('[QuorumGate startup] Angular bootstrap started');

bootstrapApplication(App, appConfig)
  .then(() => {
    console.info('[QuorumGate startup] Angular bootstrap completed', {
      durationMs: Math.round(performance.now() - bootstrapStartedAt),
    });
  })
  .catch((err) =>
    console.error('[QuorumGate startup] Angular bootstrap failed', err),
  );
