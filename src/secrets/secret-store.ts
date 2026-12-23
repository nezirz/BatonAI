import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** macOS Keychain-backed storage. Values never enter app config files. */
export class MacOSKeychainSecretStore implements SecretStore {
  constructor(private readonly service = "BatonAI") {
    if (process.platform !== "darwin") throw new Error("MacOSKeychainSecretStore requires macOS");
  }
  async get(key: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", this.service, "-a", key, "-w"]);
      return stdout.replace(/\r?\n$/, "");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
  async set(key: string, value: string): Promise<void> {
    await execFileAsync("security", ["add-generic-password", "-U", "-s", this.service, "-a", key, "-w", value]);
  }
  async delete(key: string): Promise<void> {
    try { await execFileAsync("security", ["delete-generic-password", "-s", this.service, "-a", key]); }
    catch (error) { if (!isNotFound(error)) throw error; }
  }
}

function isNotFound(error: unknown): boolean {
  const value = error as { stderr?: string; message?: string };
  const text = `${value?.stderr ?? ""} ${value?.message ?? ""}`;
  return /could not be found|item not found/i.test(text);
}
