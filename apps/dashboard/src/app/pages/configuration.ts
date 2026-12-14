import { Component, inject, signal } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { LucideArrowLeft, LucideDownload, LucideUpload } from '@lucide/angular';
import { GatewayApi } from '../gateway-api';
import { errorMessage } from '../page-state';

export async function downloadConfiguration(api: GatewayApi): Promise<void> {
  const value = await firstValueFrom(api.exportConfiguration());
  const blob = new Blob([JSON.stringify(value, null, 2)], {
    type: 'application/json',
  });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'quorumgate-listeners.json';
  link.click();
  URL.revokeObjectURL(link.href);
}

@Component({
  standalone: true,
  selector: 'app-configuration',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    LucideArrowLeft,
    LucideDownload,
    LucideUpload,
  ],
  templateUrl: './configuration.html',
})
export class Configuration {
  private readonly api = inject(GatewayApi);
  protected readonly error = signal('');
  protected readonly success = signal('');
  protected readonly busy = signal(false);
  protected readonly importText = new FormControl('', { nonNullable: true });

  protected async exportConfiguration(): Promise<void> {
    if (this.busy()) {return;}
    this.busy.set(true);
    this.error.set('');
    this.success.set('');
    try {
      await downloadConfiguration(this.api);
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
  protected async importConfiguration(): Promise<void> {
    if (this.busy()) {return;}
    this.busy.set(true);
    this.error.set('');
    this.success.set('');
    try {
      const value: unknown = JSON.parse(this.importText.value);
      await firstValueFrom(this.api.importConfiguration(value));
      this.importText.reset();
      this.success.set('Configuration imported.');
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
