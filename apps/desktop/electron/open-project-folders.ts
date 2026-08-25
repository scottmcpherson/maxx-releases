import { realpathSync, statSync } from "node:fs";

export class OpenProjectFolderQueue {
  readonly #folders = new Set<string>();

  add(candidate: string): boolean {
    try {
      const folderPath = realpathSync(candidate);
      if (!statSync(folderPath).isDirectory() || this.#folders.has(folderPath)) return false;
      this.#folders.add(folderPath);
      return true;
    } catch {
      return false;
    }
  }

  take(): string[] {
    const folders = [...this.#folders];
    this.#folders.clear();
    return folders;
  }
}
