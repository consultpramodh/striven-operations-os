import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Local workflow state, one JSON file per record, written atomically. Lives in a
 * git-ignored data folder: Striven stays the source of truth for business records.
 */
export class JsonStore<T extends { id: string }> {
  constructor(
    private readonly dir: string,
    private readonly prefix: string,
  ) {}

  newId(now: Date = new Date()): string {
    const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    return `${this.prefix}${day}-${randomBytes(3).toString("hex")}`;
  }

  private path(id: string): string {
    if (!new RegExp(`^${this.prefix}\\d{8}-[a-f0-9]{6}$`).test(id)) throw new Error(`Not a valid ID: ${id}`);
    return join(this.dir, `${id}.json`);
  }

  async save(record: T): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.path(record.id);
    await writeFile(`${target}.tmp`, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(`${target}.tmp`, target);
  }

  async get(id: string): Promise<T> {
    const path = this.path(id);
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      throw new Error(`No record with ID ${id}`);
    }
  }

  async list(): Promise<T[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const records = await Promise.all(
      names.filter((name) => name.endsWith(".json")).map(async (name) => JSON.parse(await readFile(join(this.dir, name), "utf8")) as T),
    );
    return records.sort((a, b) => b.id.localeCompare(a.id));
  }
}
