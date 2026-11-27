import fs from 'node:fs';
import path from 'node:path';
import { DataStore } from 'yt-cast-receiver';

export class JsonDataStore extends DataStore {
  private filePath: string;
  private cache: Record<string, unknown> = {};

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.cache = parsed as Record<string, unknown>;
        }
      }
    } catch (err) {
      console.warn('[JsonDataStore] Could not load store file, starting fresh:', err);
      this.cache = {};
    }
  }

  private saveToDisk(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.cache, null, 2), 'utf8');
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.cache[key] = value;
    this.saveToDisk();
  }

  async get<T>(key: string): Promise<T | null> {
    if (Object.prototype.hasOwnProperty.call(this.cache, key)) {
      return this.cache[key] as T;
    }
    return null;
  }
}
