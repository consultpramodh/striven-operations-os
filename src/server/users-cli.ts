import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { hashPin, parseUsers, type AppUser } from "./auth.js";

const USAGE = `Manage app users (tenant-manifest/users.json, git-ignored)

  npm run ops:user -- add "Name" <owner|office|tech> --pin 123456 [--employee <Striven employee ID>]
  npm run ops:user -- drop "Name"
  npm run ops:user -- list`;

const path = process.env.OPS_USERS ?? "tenant-manifest/users.json";

async function load(): Promise<AppUser[]> {
  try {
    return parseUsers(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function save(users: AppUser[]): Promise<void> {
  parseUsers({ users });
  await writeFile(path, `${JSON.stringify({ users }, null, 2)}\n`, { mode: 0o600 });
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { pin: { type: "string" }, employee: { type: "string" } },
  });
  const [command, name, role] = positionals;
  const users = await load();
  if (command === "list") {
    for (const u of users) console.log(`${u.name.padEnd(24)} ${u.role.padEnd(7)} ${u.employeeId ?? ""}`);
    return;
  }
  if (command === "add" && name && role) {
    if (!values.pin) throw new Error("--pin is required");
    const employeeId = values.employee ? Number(values.employee) : undefined;
    const others = users.filter((u) => u.name.toLowerCase() !== name.toLowerCase());
    await save([...others, { name, role: role as AppUser["role"], pin: hashPin(values.pin), ...(employeeId ? { employeeId } : {}) }]);
    console.log(`Saved ${name} (${role}).`);
    return;
  }
  if (command === "drop" && name) {
    await save(users.filter((u) => u.name.toLowerCase() !== name.toLowerCase()));
    console.log(`Dropped ${name}.`);
    return;
  }
  console.log(USAGE);
  process.exitCode = command ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
