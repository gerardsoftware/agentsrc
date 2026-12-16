import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { parseJson } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const StateVersion = 1;

const OwnershipStoreSchema = z.object({
  servers: z.array(z.string()).default([]),
  version: z.literal(StateVersion),
});

type OwnershipStore = z.infer<typeof OwnershipStoreSchema>;

/** Root directory of the local T3 Code installation (`$T3_HOME` or `~/.t3`). */
export function t3Home() {
  const fromEnv = process.env.T3_HOME?.trim();

  return fromEnv ? path.resolve(fromEnv) : path.join(homedir(), ".t3");
}

/** Local T3 Code settings file (`<T3_HOME>/userdata/settings.json`). */
export function settingsFilePath() {
  return path.join(t3Home(), "userdata", "settings.json");
}

/** Directory where agentsrc keeps T3 Code ownership state. */
export function stateDir() {
  const xdg = process.env.XDG_STATE_HOME;

  return xdg ? path.join(xdg, "agentsrc") : path.join(homedir(), ".agents", ".state");
}

/** Separate ownership file per canonical T3 instance so symlinks and distinct `T3_HOME`s stay consistent. */
export function ownershipFilePath(instanceKey: string) {
  const canonical = canonicalizePath(instanceKey);
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);

  return path.join(stateDir(), `t3code-ownership-${digest}.json`);
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);

  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);

    if (parent === resolved) {
      return resolved;
    }

    return path.join(canonicalizePath(parent), path.basename(resolved));
  }
}

export async function listOwnedServers(instanceKey: string): Promise<Array<string>> {
  const store = await readOwnershipStore(instanceKey);

  return store.servers;
}

export async function isOwnedServer(instanceKey: string, name: string): Promise<boolean> {
  const owned = await listOwnedServers(instanceKey);

  return owned.includes(name);
}

/** True when agentsrc owns at least one server in the current T3 Code instance. */
export async function hasOwnedServers(instanceKey: string): Promise<boolean> {
  const owned = await listOwnedServers(instanceKey);

  return owned.length > 0;
}

export async function addOwnedServer(instanceKey: string, name: string): Promise<void> {
  const store = await readOwnershipStore(instanceKey);
  const servers = uniqueSorted([...store.servers, name]);
  await writeOwnershipStore(instanceKey, { servers, version: StateVersion });
}

export async function removeOwnedServer(instanceKey: string, name: string): Promise<void> {
  const store = await readOwnershipStore(instanceKey);

  if (!store.servers.includes(name)) {
    return;
  }

  const servers = store.servers.filter((item) => item !== name);
  await writeOwnershipStore(instanceKey, { servers, version: StateVersion });
}

async function readOwnershipStore(instanceKey: string): Promise<OwnershipStore> {
  const file = ownershipFilePath(instanceKey);
  const text = await readText(file);

  if (text === undefined) {
    return { servers: [], version: StateVersion };
  }

  const parsed = OwnershipStoreSchema.safeParse(parseJson(text, file));

  if (!parsed.success) {
    throw new OperationError(`${file} is not a valid T3 Code ownership store.`);
  }

  return parsed.data;
}

async function writeOwnershipStore(instanceKey: string, store: OwnershipStore): Promise<void> {
  await writeFileAtomic(
    ownershipFilePath(instanceKey),
    `${JSON.stringify(store, undefined, 2)}\n`,
    {
      mode: 0o600,
    }
  );
}

function uniqueSorted(items: Array<string>) {
  return [...new Set(items)].toSorted((left, right) => left.localeCompare(right));
}
