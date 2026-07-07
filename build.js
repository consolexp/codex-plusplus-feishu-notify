/**
 * Build script for the Feishu Notify tweak.
 *
 * Bundles main + renderer entry points with esbuild into a single
 * self-contained index.js, then deploys it (plus node_modules for the
 * Feishu SDK, which is too large to inline) to the Codex++ tweak folder.
 *
 * Layering (see src/):
 *   src/shared    - constants, i18n, ipc channel names, logger (both procs)
 *   src/feishu    - Feishu transport: SDK long-connection + REST client, cards, images
 *   src/agent     - Codex agent bridge: webview injection probe + adapter
 *   src/core      - orchestration: state store, session manager, notifier, router
 *   src/main      - main-process entry (wires everything)
 *   src/renderer  - renderer-process entry (settings UI + sidebar toggle)
 *
 * Usage: node build.js [--watch]
 */

const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const OUT_FILE = path.join(ROOT, "index.js");
const MAIN_ENTRY = path.join(ROOT, "src", "main", "index.js");
const RENDERER_ENTRY = path.join(ROOT, "src", "renderer", "index.js");

const TWEAK_ID = "io.github.consolexp.feishu-notify";

const isWatch = process.argv.includes("--watch");

// Node built-ins + the Feishu SDK stay external in the main bundle.
// The SDK is 5MB+ and cannot be inlined; it is required at runtime from
// node_modules deployed next to index.js.
const NODE_EXTERNALS = [
  "fs",
  "path",
  "os",
  "crypto",
  "stream",
  "http",
  "https",
  "url",
  "util",
  "events",
  "buffer",
  "child_process",
  "electron",
  "@larksuiteoapi/node-sdk",
  "bufferutil",
  "utf-8-validate",
];

async function build() {
  console.log("[build] Bundling main process code...");
  const mainResult = await esbuild.build({
    entryPoints: [MAIN_ENTRY],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: ["node18"],
    write: false,
    minify: false,
    sourcemap: false,
    legalComments: "none",
    external: NODE_EXTERNALS,
    define: {
      "process.env.NODE_ENV": isWatch ? '"development"' : '"production"',
    },
  });
  const mainCode = mainResult.outputFiles[0].text;

  console.log("[build] Bundling renderer process code...");
  const rendererResult = await esbuild.build({
    entryPoints: [RENDERER_ENTRY],
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: ["chrome110"],
    write: false,
    minify: !isWatch,
    sourcemap: isWatch ? "inline" : false,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": isWatch ? '"development"' : '"production"',
    },
  });
  const rendererCode = rendererResult.outputFiles[0].text;

  console.log("[build] Generating final index.js...");
  const entryCode = `/**
 * Feishu Notify - Auto-generated entry file (DO NOT EDIT)
 * Run "node build.js" to regenerate.
 *
 * scope: "both" - runs in both main and renderer processes.
 * Main: full Node.js, uses the Feishu SDK + fetch to call the Open API.
 * Renderer: sandboxed, uses bundled code via new Function().
 */

// --- Main process bundle (inlined) ---
const __MAIN_BUNDLE = ${JSON.stringify(mainCode)};

// --- Renderer process bundle (inlined) ---
const __RENDERER_BUNDLE = ${JSON.stringify(rendererCode)};

let __mainModule = null;
let __rendererModule = null;

module.exports = {
  async start(api) {
    if (api.process === "main") {
      const moduleObj = { exports: {} };
      const fn = new Function("module", "exports", "require", "console", "process", "Buffer", "fetch", "FormData", "Blob", "__dirname", "__filename", __MAIN_BUNDLE);
      fn(moduleObj, moduleObj.exports, require, console, process, Buffer, fetch, FormData, Blob, __dirname, __filename);
      __mainModule = moduleObj.exports;
      return __mainModule.start(api);
    } else {
      const moduleObj = { exports: {} };
      const fn = new Function("module", "exports", "console", __RENDERER_BUNDLE);
      fn(moduleObj, moduleObj.exports, console);
      __rendererModule = moduleObj.exports;
      return __rendererModule.start(api);
    }
  },

  async stop() {
    if (__mainModule) {
      try { await __mainModule.stop(); } catch {}
      __mainModule = null;
    }
    if (__rendererModule) {
      try { await __rendererModule.stop(); } catch {}
      __rendererModule = null;
    }
  },
};
`;

  fs.writeFileSync(OUT_FILE, entryCode, "utf8");
  const sizeKB = Math.round(Buffer.byteLength(entryCode, "utf8") / 1024);
  console.log(`[build] Done! Output: ${OUT_FILE} (${sizeKB} KB)`);

  deploy();
}

function deploy() {
  const DEPLOY_DIR = path.join(
    process.env.APPDATA || process.env.HOME || "",
    "codex-plusplus",
    "tweaks",
    TWEAK_ID
  );
  if (!fs.existsSync(DEPLOY_DIR)) {
    try {
      fs.mkdirSync(DEPLOY_DIR, { recursive: true });
    } catch (e) {
      console.log(`[build] Warning: cannot create deploy dir: ${DEPLOY_DIR} (${e.message})`);
      return;
    }
  }

  // 1. index.js
  fs.copyFileSync(OUT_FILE, path.join(DEPLOY_DIR, "index.js"));

  // 2. manifest.json
  const manifestSrc = path.join(ROOT, "manifest.json");
  if (fs.existsSync(manifestSrc)) {
    fs.copyFileSync(manifestSrc, path.join(DEPLOY_DIR, "manifest.json"));
  }

  // 3. node_modules (Feishu SDK) — copy once; skip if already present.
  const sdkSrc = path.join(ROOT, "node_modules", "@larksuiteoapi");
  const sdkDstRoot = path.join(DEPLOY_DIR, "node_modules");
  const sdkDst = path.join(sdkDstRoot, "@larksuiteoapi");
  if (fs.existsSync(sdkSrc)) {
    if (!fs.existsSync(sdkDst)) {
      console.log("[build] Copying Feishu SDK node_modules (first deploy)...");
      copyNodeModules(path.join(ROOT, "node_modules"), sdkDstRoot);
    }
  } else {
    console.log("[build] Warning: @larksuiteoapi SDK not found in node_modules. Run `npm install` first.");
  }

  console.log(`[build] Deployed to: ${DEPLOY_DIR}`);
}

/**
 * Copy the full node_modules tree (SDK + its transitive deps) to the
 * deploy directory. Uses fs.cpSync recursively.
 */
function copyNodeModules(srcRoot, dstRoot) {
  try {
    fs.mkdirSync(dstRoot, { recursive: true });
    fs.cpSync(srcRoot, dstRoot, { recursive: true, force: true });
  } catch (e) {
    console.log(`[build] Warning: node_modules copy failed: ${e.message}`);
  }
}

if (isWatch) {
  console.log("[build] Watching for changes...");
  let rebuildTimer = null;
  const watchDirs = [path.join(ROOT, "src")];
  watchDirs.forEach((dir) => {
    if (fs.existsSync(dir)) {
      fs.watch(dir, { recursive: true }, () => {
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(() => build().catch(console.error), 300);
      });
    }
  });
  build().catch(console.error);
} else {
  build().catch((e) => {
    console.error("[build] Failed:", e);
    process.exit(1);
  });
}
