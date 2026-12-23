const playwrightCoreBundle = "node_modules/playwright-core/lib/coreBundle.js";
const inspectorImport = 'inspector = __toESM(require("inspector"));';

export default {
  pkg: {
    assets: [
      "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "node_modules/playwright-core/browsers.json"
    ],
    transform(filePath, contents) {
      if (!filePath.endsWith(playwrightCoreBundle)) return;
      const source = String(contents);
      if (!source.includes(inspectorImport)) throw new Error("Playwright Inspector hook changed; review the sidecar packaging transform");
      return source.replace(inspectorImport, 'inspector = __toESM({ url: () => undefined });');
    }
  }
};
