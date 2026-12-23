import { ModelCatalogStore } from "../models/catalog-store.js";
import { ModelManagementService } from "../models/model-management-service.js";
import { MacOSKeychainSecretStore } from "../secrets/secret-store.js";
import { AgentApplicationService } from "../agent/agent-application-service.js";
import { createBatonRuntime } from "../runtime/create-runtime.js";
import { BrowserSession } from "../tools/browser/browser-session.js";
import { createBrowserTools } from "../tools/browser/browser-tools.js";
import { DesktopSession } from "../tools/desktop/desktop-session.js";
import { createDesktopTools } from "../tools/desktop/desktop-tools.js";
import { ModelManagementBridgeServer } from "./management-bridge-server.js";

async function main() {
  const databasePath = process.env.BATONAI_DATABASE_PATH;
  const token = process.env.BATONAI_BRIDGE_TOKEN;
  if (!databasePath) throw new Error("BATONAI_DATABASE_PATH is required");
  if (!token || token.length < 40) throw new Error("BATONAI_BRIDGE_TOKEN must be a fresh random token with at least 40 characters");

  const catalog = new ModelCatalogStore(databasePath);
  const secrets = new MacOSKeychainSecretStore();
  const browser = new BrowserSession();
  const desktop = new DesktopSession();
  const runtime = await createBatonRuntime({ catalog, secrets, tools: [...createBrowserTools(browser), ...createDesktopTools(desktop)] });
  if (!runtime.history) throw new Error("Persisted task history did not initialize");
  runtime.history.recoverInterruptedRuns();
  const service = new ModelManagementService(catalog, secrets);
  const agent = new AgentApplicationService(runtime.agent, runtime.history);
  const bridge = new ModelManagementBridgeServer(service, token, 0, agent);
  const { url } = await bridge.start();

  // This is the sole stdout protocol line consumed by the Tauri host.
  process.stdout.write(`${JSON.stringify({ type: "ready", url })}\n`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try { await bridge.close(); }
    finally {
      await browser.close().catch(() => undefined);
      catalog.close();
      process.exit(0);
    }
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
