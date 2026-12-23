import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const environment = { ...process.env };
if (process.platform === "darwin") {
  environment.MACOSX_DEPLOYMENT_TARGET ??= "13.0";
  const compatibleSdk = "/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk";
  if (!environment.SDKROOT && existsSync(compatibleSdk)) environment.SDKROOT = compatibleSdk;
}

const cli = fileURLToPath(new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url));
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { env: environment, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
