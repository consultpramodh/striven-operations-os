import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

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

export class Sessions {
  private readonly failures = new Map<string, number[]>();

  constructor(private readonly secret: string) {
    if (secret.length < 32) throw new Error("SOS_APP_SECRET must be at least 32 characters.");
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }

  issue(user: AppUser, now = Date.now()): string {
    const body = {
      name: user.name,
      role: user.role,
      exp: now + SESSION_HOURS * 3_600_000,
      ...(user.employeeId === undefined ? {} : { employeeId: user.employeeId }),
    };
    const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  read(token: string | undefined, now = Date.now()): Session | null {
    if (!token) return null;
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return null;
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Session & { exp: number };
      if (typeof body.exp !== "number" || body.exp < now) return null;
      return { name: body.name, role: body.role, ...(body.employeeId === undefined ? {} : { employeeId: body.employeeId }) };
    } catch {
      return null;
    }
  }

  /** Five wrong PINs for a name within 15 minutes locks that name for the rest of the window. */
  login(users: AppUser[], name: string, pin: string, now = Date.now()): AppUser | null {
    const key = name.trim().toLowerCase();
    const recent = (this.failures.get(key) ?? []).filter((t) => now - t < 15 * 60_000);
    if (recent.length >= 5) throw new Error("Too many wrong PINs. Try again in 15 minutes.");
    const user = users.find((u) => u.name.toLowerCase() === key);
    if (user && checkPin(pin, user.pin)) {
      this.failures.delete(key);
      return user;
    }
    recent.push(now);
    this.failures.set(key, recent);
    return null;
  }
}
