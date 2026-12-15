import type { RpcListener } from "@quorum-gate/shared-types";

import { openConfigurationDatabase } from "./configuration-database";

export class GatewayRepository {
  private readonly db;

  constructor(readonly databasePath: string) {
    this.db = openConfigurationDatabase(databasePath);
  }

  listListeners(): RpcListener[] {
    const rows = this.db
      .prepare("SELECT config_json FROM listeners ORDER BY rowid")
      .all() as { config_json: string }[];
    return rows.map((row) => JSON.parse(row.config_json) as RpcListener);
  }

  saveListeners(listeners: RpcListener[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM listeners").run();
      const insert = this.db.prepare(
        "INSERT INTO listeners(id, slug, config_json) VALUES (?, ?, ?)",
      );
      for (const listener of listeners) {
        insert.run(listener.id, listener.slug, JSON.stringify(listener));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
