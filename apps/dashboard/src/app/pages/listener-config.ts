import { Component, signal } from "@angular/core";
import { FormControl, ReactiveFormsModule } from "@angular/forms";
import { firstValueFrom } from "rxjs";
import { PageState, errorMessage } from "../page-state";
import type { ListenerConfigurationSnapshot } from "../gateway-api";

@Component({
  standalone: true,
  selector: "app-listener-config",
  imports: [ReactiveFormsModule],
  templateUrl: "./listener-config.html",
})
export class ListenerConfig extends PageState {
  protected readonly text = new FormControl("", { nonNullable: true });
  protected readonly ready = signal(false);
  protected readonly saved = signal(false);
  private revision = "";

  constructor() {
    super();
    this.load(
      () => this.api.listenerConfiguration(),
      (snapshot) => this.receive(snapshot),
      false,
      () => {
        this.ready.set(false);
        this.saved.set(false);
        this.revision = "";
        this.text.setValue("");
      },
    );
  }

  private receive(snapshot: ListenerConfigurationSnapshot): void {
    this.revision = snapshot.revision;
    this.text.setValue(JSON.stringify(snapshot.configuration, null, 2));
    this.ready.set(true);
  }

  protected async save(): Promise<void> {
    if (this.busy() || !this.ready()) {
      return;
    }
    this.busy.set(true);
    this.error.set("");
    this.saved.set(false);
    const context = this.currentContext();
    try {
      const result = await firstValueFrom(
        this.api.saveListenerConfiguration(this.revision, this.text.value),
      );
      if (this.isCurrent(context)) {
        this.receive(result);
        this.saved.set(true);
      }
    } catch (error) {
      if (this.isCurrent(context)) {
        this.error.set(errorMessage(error));
      }
    } finally {
      if (this.isCurrent(context)) {
        this.busy.set(false);
      }
    }
  }
}
