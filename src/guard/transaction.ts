import type { DatabaseSync } from "node:sqlite";

/**
 * Saves everything `run` writes, or none of it. It also makes many small writes one
 * trip to the disk. A savepoint, unlike `BEGIN`, works inside a transaction the
 * guard already opened on the same file.
 */
export function transaction(db: DatabaseSync, run: () => void): void {
  db.exec("SAVEPOINT module");
  try {
    run();
  } catch (error) {
    db.exec("ROLLBACK TO module; RELEASE module");
    throw error;
  }
  db.exec("RELEASE module");
}
