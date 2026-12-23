import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { exec } from "@yao-pkg/pkg";

let rustHost;
try {
  rustHost = execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();
} catch {
  const version = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  rustHost = version.match(/^host: (\S+)$/m)?.[1];
}
const host = process.env.TAURI_ENV_TARGET_TRIPLE ?? rustHost;
if (host !== rustHost) throw new Error(`Cross-architecture sidecar builds are not configured (${rustHost} -> ${host})`);
const targets = {
  "aarch64-apple-darwin": "node24-macos-arm64",
  "x86_64-apple-darwin": "node24-macos-x64"
};
const pkgTarget = targets[host];
if (!pkgTarget) throw new Error(`Sidecar build target is not configured: ${host}`);

const binaryDirectory = join("src-tauri", "binaries");
mkdirSync(binaryDirectory, { recursive: true });
const output = join(binaryDirectory, `batonai-sidecar-${host}`);
await exec(["dist/bridge/sidecar.js", "--config", "pkg.config.mjs", "--target", pkgTarget, "--output", output]);
process.stdout.write(`Built BatonAI sidecar for ${host}\n`);
