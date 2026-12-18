import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type Role = "owner" | "office" | "tech";

export interface AppUser {
  name: string;
  role: Role;
  employeeId?: number;
  pin: string;
}

export interface Session {
  name: string;
  role: Role;
  employeeId?: number;
}

const SESSION_HOURS = 12;

export function hashPin(pin: string, salt = randomBytes(16).toString("hex")): string {
  if (!/^\d{6,12}$/.test(pin)) throw new Error("A PIN is 6 to 12 digits.");
  return `scrypt$${salt}$${scryptSync(pin, salt, 32).toString("hex")}`;
}

export function checkPin(pin: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const actual = scryptSync(pin, salt, 32);
  const expected = Buffer.from(hash, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

export function parseUsers(raw: unknown): AppUser[] {
  const list = (raw as { users?: unknown } | null)?.users;
  if (!Array.isArray(list)) throw new Error('users file: expected { "users": [...] }');
  const names = new Set<string>();
  return list.map((entry, index) => {
    const u = entry as Partial<AppUser>;
    if (typeof u.name !== "string" || !u.name.trim()) throw new Error(`users[${index}]: name is required`);
    if (u.role !== "owner" && u.role !== "office" && u.role !== "tech") throw new Error(`users[${index}]: role must be owner, office or tech`);
    if (typeof u.pin !== "string" || !u.pin.startsWith("scrypt$")) throw new Error(`users[${index}]: pin must be a hash from npm run ops:user`);
    if (u.role === "tech" && (typeof u.employeeId !== "number" || u.employeeId <= 0)) throw new Error(`users[${index}]: a technician needs employeeId`);
    const key = u.name.trim().toLowerCase();
    if (names.has(key)) throw new Error(`users file: ${u.name} is listed twice`);
    names.add(key);
    return { name: u.name.trim(), role: u.role, pin: u.pin, ...(typeof u.employeeId === "number" ? { employeeId: u.employeeId } : {}) };
  });
}

export async function loadUsers(path: string): Promise<AppUser[]> {
  return parseUsers(JSON.parse(await readFile(path, "utf8")));
}

async function writePrivate(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600);
}

export interface UserChange {
  name: string;
  role: Role;
  pin?: string;
  employeeId?: number;
}

/**
 * The people who can sign in, kept in a private file. Changes are saved straight away and
 * take effect on the next request: a removed person or a changed PIN ends existing sessions.
 */
export class UserDirectory {
  constructor(
    private users: AppUser[],
    private readonly path: string | null,
  ) {}

  static async load(path: string): Promise<UserDirectory> {
    return new UserDirectory(await loadUsers(path), path);
  }

  all(): AppUser[] {
    return this.users;
  }

  find(name: string): AppUser | undefined {
    const key = name.trim().toLowerCase();
    return this.users.find((u) => u.name.toLowerCase() === key);
  }

  list(): Array<Omit<AppUser, "pin">> {
    return this.users.map(({ pin: _pin, ...rest }) => rest);
  }

  async upsert(change: UserChange): Promise<void> {
    const name = change.name.trim();
    if (!name || name.length > 60) throw new Error("A name is 1 to 60 characters.");
    if (change.role === "tech" && !(typeof change.employeeId === "number" && change.employeeId > 0)) {
      throw new Error("A technician needs their Striven employee ID.");
    }
    const existing = this.find(name);
    if (!existing && !change.pin) throw new Error("A new person needs a PIN.");
    const next: AppUser = {
      name: existing?.name ?? name,
      role: change.role,
      pin: change.pin ? hashPin(change.pin) : (existing as AppUser).pin,
      ...(change.role === "tech" && change.employeeId !== undefined ? { employeeId: change.employeeId } : {}),
    };
    const users = existing ? this.users.map((u) => (u === existing ? next : u)) : [...this.users, next];
    if (!users.some((u) => u.role === "owner")) throw new Error("Keep at least one owner.");
    await this.save(users);
  }

  async remove(name: string): Promise<void> {
    const existing = this.find(name);
    if (!existing) throw new Error(`${name} is not a user.`);
    const users = this.users.filter((u) => u !== existing);
    if (!users.some((u) => u.role === "owner")) throw new Error("Keep at least one owner.");
    await this.save(users);
  }

  private async save(users: AppUser[]): Promise<void> {
    parseUsers({ users });
    if (this.path) await writePrivate(this.path, `${JSON.stringify({ users }, null, 2)}\n`);
    this.users = users;
  }
}

export class Sessions {
  private readonly failures = new Map<string, number[]>();

  /** lockPath: where failed sign-ins are kept, so a restart does not clear a lockout. */
  constructor(
    private readonly secret: string,
    private readonly lockPath: string | null = null,
  ) {
    if (secret.length < 32) throw new Error("SOS_APP_SECRET must be at least 32 characters.");
    if (lockPath && existsSync(lockPath)) {
      try {
        const saved = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
        for (const [key, times] of Object.entries(saved)) {
          if (Array.isArray(times)) this.failures.set(key, times.filter((t): t is number => typeof t === "number"));
        }
      } catch {
        // A damaged lockout file only loses lockouts; it must not stop sign-in.
      }
    }
  }

  private saving: Promise<void> = Promise.resolve();

  /** Saves are queued so that two in quick succession never share the temporary file. */
  private persist(): void {
    const path = this.lockPath;
    if (!path) return;
    this.saving = this.saving
      .then(() => writePrivate(path, JSON.stringify(Object.fromEntries(this.failures))))
      .catch(() => undefined);
  }

  /** Resolves once every lockout change so far is on disk. */
  settled(): Promise<void> {
    return this.saving;
  }

  /** Changes whenever the person's PIN or role changes, ending sessions issued before. */
  private stamp(user: AppUser): string {
    return this.sign(`${user.name.toLowerCase()}|${user.role}|${user.employeeId ?? ""}|${user.pin}`).slice(0, 16);
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }

  issue(user: AppUser, now = Date.now()): string {
    const body = {
      name: user.name,
      role: user.role,
      exp: now + SESSION_HOURS * 3_600_000,
      v: this.stamp(user),
      ...(user.employeeId === undefined ? {} : { employeeId: user.employeeId }),
    };
    const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  read(token: string | undefined, users: UserDirectory, now = Date.now()): Session | null {
    if (!token) return null;
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return null;
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Session & { exp: number; v?: string };
      if (typeof body.exp !== "number" || body.exp < now) return null;
      const user = users.find(body.name);
      if (!user || body.v !== this.stamp(user)) return null;
      return { name: body.name, role: body.role, ...(body.employeeId === undefined ? {} : { employeeId: body.employeeId }) };
    } catch {
      return null;
    }
  }

  /** Five wrong PINs for a name within 15 minutes locks that name for the rest of the window. */
  login(users: UserDirectory, name: string, pin: string, now = Date.now()): AppUser | null {
    const key = name.trim().toLowerCase();
    const recent = (this.failures.get(key) ?? []).filter((t) => now - t < 15 * 60_000);
    if (recent.length >= 5) throw new Error("Too many wrong PINs. Try again in 15 minutes.");
    const user = users.find(key);
    if (user && checkPin(pin, user.pin)) {
      if (this.failures.delete(key)) this.persist();
      return user;
    }
    recent.push(now);
    this.failures.set(key, recent);
    this.persist();
    return null;
  }
}
