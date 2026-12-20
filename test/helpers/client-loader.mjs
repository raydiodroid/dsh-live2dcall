import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

// One browser realm and module cache per fixture. Resolve real internal
// modules by default, substituting only the fixture's platform boundaries.
const root = new URL("../../src/client/", import.meta.url);
export function clientLoader(globals, overrides = {}) {
  globals.TextDecoder ??= TextDecoder;
  const cache = new Map();
  function load(id, base = root) {
    if (Object.hasOwn(overrides, id)) return overrides[id];
    if (!id.startsWith(".")) throw Error("Missing client fixture for " + id);
    const url = new URL(id, base);
    if (url.pathname.endsWith(".mjs")) return createRequire(url)(fileURLToPath(url));
    if (cache.has(url.href)) return cache.get(url.href).exports;
    const source = readFileSync(url, "utf8");
    if (url.pathname.endsWith(".css")) return source;
    const module = { exports: {} };
    cache.set(url.href, module);
    const factory = runInNewContext(
      "(function(module, exports, require) {\n" + source + "\n})",
      globals, { filename: fileURLToPath(url) },
    );
    factory(module, module.exports, name => load(name, url));
    return module.exports;
  }
  return load;
}
