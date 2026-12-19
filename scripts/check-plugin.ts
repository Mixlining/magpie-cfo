import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors: string[] = [];

function check(cond: boolean, message: string): void {
  if (!cond) {
    errors.push(message);
  }
}

interface PackageJson {
  name?: string;
  main?: string;
  type?: string;
  exports?: Record<string, string>;
  files?: string[];
  keywords?: string[];
  dependencies?: Record<string, string>;
  magpie?: {
    name?: string;
    options?: Record<string, unknown>;
    panels?: Array<{ slot?: string; file?: string; title?: string }>;
  };
}

async function main(): Promise<void> {
  // 1. Validate package.json
  const pkgPath = join(rootDir, "package.json");
  check(existsSync(pkgPath), "package.json is missing");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJson;

  check(pkg.name === "magpie-cfo", `Expected package name "magpie-cfo", got ${String(pkg.name)}`);
  check(pkg.type === "module", 'package.json must set "type": "module"');
  check(pkg.main === "./opencode.mjs", 'package.json must set "main": "./opencode.mjs"');
  check(
    pkg.exports?.["."] === "./opencode2.mjs",
    'package.json must set exports["."] to "./opencode2.mjs"',
  );
  check(
    !pkg.dependencies || Object.keys(pkg.dependencies).length === 0,
    "package.json must have zero runtime dependencies",
  );
  check(
    !pkg.keywords?.includes("magpie-page"),
    'package.json keywords must NOT include "magpie-page" for a provider plugin',
  );
  check(
    Array.isArray(pkg.files) &&
      ["opencode.mjs", "opencode2.mjs", "src/", "ui/"].every((f) => pkg.files?.includes(f)),
    "package.json files must include opencode.mjs, opencode2.mjs, src/, ui/",
  );
  check(
    typeof pkg.magpie?.options?.clientVersion === "string" &&
      typeof pkg.magpie?.options?.userAgent === "string",
    "package.json magpie.options must define clientVersion and userAgent strings",
  );

  // 2. Validate Magpie panels & CSP compliance
  const panels = pkg.magpie?.panels ?? [];
  check(panels.length > 0, "package.json magpie.panels must declare at least one panel");
  for (const panel of panels) {
    check(Boolean(panel.slot && panel.file), "panel entry must define slot and file");
    if (!panel.file) continue;
    const panelPath = join(rootDir, panel.file);
    check(existsSync(panelPath), `panel file not found: ${panel.file}`);
    if (!existsSync(panelPath)) continue;

    const html = readFileSync(panelPath, "utf8");
    check(html.includes('src="_magpie/bridge.js"'), `${panel.file} must load _magpie/bridge.js`);
    check(html.includes('src="settings.js"'), `${panel.file} must load external settings.js`);
    check(
      !/<form\b/i.test(html),
      `${panel.file} must not contain <form> tags (form-action 'none')`,
    );
    check(
      !/\son[a-z]+\s*=/i.test(html),
      `${panel.file} must not contain inline event handlers (on*=)`,
    );
    check(
      !/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']https?:\/\//i.test(html),
      `${panel.file} must not reference external http(s) scripts or stylesheets`,
    );
    const scriptMatches = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
    for (const match of scriptMatches) {
      const attrs = match[1] ?? "";
      const body = (match[2] ?? "").trim();
      check(/\bsrc\s*=/i.test(attrs), `${panel.file} must not contain inline <script> elements`);
      check(body.length === 0, `${panel.file} <script src="..."> tags must be empty`);
      check(
        !/\btype\s*=\s*["']?module\b/i.test(attrs),
        `${panel.file} scripts should be classic scripts (no type="module") for magpie web inlining`,
      );
    }
  }

  const settingsJsPath = join(rootDir, "ui", "settings.js");
  check(existsSync(settingsJsPath), "ui/settings.js is missing");
  if (existsSync(settingsJsPath)) {
    const js = readFileSync(settingsJsPath, "utf8");
    check(
      !/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/.test(js),
      "ui/settings.js must not perform network calls (connect-src 'none')",
    );
  }

  // 3. Validate OpenCode 1.x / Magpie entry (opencode.mjs)
  const v1Mod = (await import(pathToFileURL(join(rootDir, "opencode.mjs")).href)) as Record<
    string,
    unknown
  >;
  const v1Entries = Object.entries(v1Mod);
  check(v1Entries.length > 0, "opencode.mjs exports no plugin functions");
  for (const [key, value] of v1Entries) {
    check(
      typeof value === "function",
      `opencode.mjs export "${key}" is not a function (OpenCode 1.x requires plugin-only exports)`,
    );
  }

  const pluginFn = v1Mod.CodeFreeAuthPlugin;
  check(typeof pluginFn === "function", "opencode.mjs must export CodeFreeAuthPlugin");
  if (typeof pluginFn === "function") {
    const hooks = (await pluginFn({}, {})) as {
      config?: (cfg: { provider: Record<string, unknown> }) => Promise<void>;
      auth?: {
        provider?: string;
        methods?: Array<{ type?: string; authorize?: unknown }>;
        loader?: unknown;
        refresh?: unknown;
      };
      provider?: { id?: string; models?: unknown };
      "chat.headers"?: unknown;
    };
    check(typeof hooks.config === "function", "hooks.config must be a function");
    check(typeof hooks["chat.headers"] === "function", 'hooks["chat.headers"] must be a function');
    check(hooks.provider?.id === "codefree", 'hooks.provider.id must be "codefree"');
    check(typeof hooks.provider?.models === "function", "hooks.provider.models must be a function");
    check(hooks.auth?.provider === "codefree", 'hooks.auth.provider must be "codefree"');
    check(typeof hooks.auth?.loader === "function", "hooks.auth.loader must be a function");
    check(typeof hooks.auth?.refresh === "function", "hooks.auth.refresh must be a function");
    check(
      Array.isArray(hooks.auth?.methods) &&
        hooks.auth.methods.length > 0 &&
        hooks.auth.methods[0]?.type === "oauth" &&
        typeof hooks.auth.methods[0]?.authorize === "function",
      "hooks.auth.methods must include an oauth method with authorize()",
    );
  }

  // 4. Validate OpenCode 2.x entry (opencode2.mjs)
  const v2Mod = (await import(pathToFileURL(join(rootDir, "opencode2.mjs")).href)) as {
    default?: { id?: string; setup?: unknown };
  };
  check(
    typeof v2Mod.default === "object" &&
      v2Mod.default !== null &&
      v2Mod.default.id === "magpie-cfo" &&
      typeof v2Mod.default.setup === "function",
    'opencode2.mjs must export default { id: "magpie-cfo", setup }',
  );

  if (errors.length > 0) {
    console.error("✗ plugin contract check failed:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log("✓ plugin contract check passed (package.json, ui CSP, opencode.mjs, opencode2.mjs)");
}

void main();
