import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ReceiptImage, ReceiptRecord } from "./types.js";

const MEDIA_TYPES: Record<string, ReceiptImage["mediaType"]> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * Local review queue: one JSON file per receipt plus a copy of the photo.
 * Lives outside Git (receipts-data/ is ignored). Striven stays the source of
 * truth for bills; this only holds workflow state.
 */
export class ReceiptStore {
  constructor(private readonly root: string) {}

  private recordsDir(): string {
    return join(this.root, "records");
  }

  private imagesDir(): string {
    return join(this.root, "images");
  }

  ledgerPath(): string {
    return join(this.root, "audit-ledger.jsonl");
  }

  async importImage(sourcePath: string): Promise<{ image: ReceiptImage; data: Buffer }> {
    const mediaType = MEDIA_TYPES[extname(sourcePath).toLowerCase()];
    if (!mediaType) throw new Error("Receipt photos must be JPG, PNG, WEBP or GIF.");
    const data = await readFile(sourcePath);
    if (data.length === 0) throw new Error("The photo file is empty.");
    if (data.length > MAX_IMAGE_BYTES) throw new Error("The photo is larger than 5 MB; resize it first.");
    const sha256 = createHash("sha256").update(data).digest("hex");
    await mkdir(this.imagesDir(), { recursive: true });
    const storedPath = join(this.imagesDir(), `${sha256}${extname(sourcePath).toLowerCase()}`);
    await copyFile(sourcePath, storedPath);
    return { image: { storedPath, sha256, mediaType, bytes: data.length }, data };
  }

  async readImage(image: ReceiptImage): Promise<Buffer> {
    return readFile(image.storedPath);
  }

  newId(now: Date = new Date()): string {
    return `R${now.toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex")}`;
  }

  async save(record: ReceiptRecord): Promise<void> {
    await mkdir(this.recordsDir(), { recursive: true });
    const target = join(this.recordsDir(), `${record.id}.json`);
    const temp = `${target}.tmp`;
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(temp, target);
  }

  async get(id: string): Promise<ReceiptRecord> {
    if (!/^R\d{8}-[a-f0-9]{6}$/.test(id)) throw new Error(`Not a receipt ID: ${id}`);
    try {
      return JSON.parse(await readFile(join(this.recordsDir(), `${id}.json`), "utf8")) as ReceiptRecord;
    } catch {
      throw new Error(`No receipt with ID ${id}`);
    }
  }

  async list(): Promise<ReceiptRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.recordsDir());
    } catch {
      return [];
    }
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => JSON.parse(await readFile(join(this.recordsDir(), name), "utf8")) as ReceiptRecord),
    );
    return records.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
  }
}
