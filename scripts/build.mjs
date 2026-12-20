import { copyFile, readFile, readdir, mkdir, stat, writeFile } from "node:fs/promises";
import vm from "node:vm";
import { DEFAULT_REACTIONS, DEFAULT_AUTO_GESTURES, LEGACY_STUDIO } from "../src/host/avatar-presets.mjs";

const root = new URL("../", import.meta.url);
const read = file => readFile(new URL(file, root), "utf8");

// Portable modules use named imports and a single named export list. Keep
// private scopes intact. Unsupported syntax fails the classic Script check.
async function portable(file) {
  const source = await read("src/" + file);
  return source
    .replace(/^[ \t]*import\s*\{([\w,\s]+)\}\s*from\s*(["'][./\w-]+["']);?[ \t]*$/gm, "const {$1} = require($2);")
    .replace(/\bexport\s*\{([\w,\s]+)\};?\s*$/u, "module.exports = {$1};");
}

function loader(modules, entry, external) {
  const factories = Object.entries(modules).map(([id, body]) =>
    JSON.stringify(id) + ": function(module, exports, require) {\n" + body + "\n}");
  return [
    '"use strict";',
    "const factories = {" + factories.join(",\n") + "};",
    "const cache = new Map();",
    "function load(id) {",
    "  if (!Object.hasOwn(factories, id)) " + external,
    "  if (cache.has(id)) return cache.get(id).exports;",
    "  const module = { exports: {} };",
    "  cache.set(id, module);",
    "  factories[id](module, module.exports, load);",
    "  return module.exports;",
    "}",
    "return load(" + JSON.stringify(entry) + ");",
  ].join("\n");
}

const contract = await portable("host/avatar-contract.mjs");
const framing = await portable("avatar/framing.mjs");
const client = {
  "../host/audio-settings.mjs": await portable("host/audio-settings.mjs"),
  "../host/avatar-contract.mjs": contract,
  "../host/call-contract.mjs": await portable("host/call-contract.mjs"),
  "../host/avatar-presets.mjs": "exports.LEGACY_STUDIO = " + JSON.stringify(LEGACY_STUDIO) + ";",
  "../avatar/framing.mjs": framing,
  "./styles.css": "module.exports = " + JSON.stringify(await read("src/client/styles.css")) + ";",
};
const files = await readdir(new URL("src/client/", root));
for (const name of files.filter(name => name.endsWith(".cjs")).sort())
  client["./" + name] = await read("src/client/" + name);

// DSH registers the factory and supplies React.
const bundle = 'window.__ModuleLoader__.load({id:"dsh-live2dcall",factory(hostRequire){\n' +
  loader(client, "./index.cjs", "return hostRequire(id);") + "\n}});\n";

// A Blob Worker has no external loader. Keep the vendor prefix byte for byte.
// Only include renderer fallback data for manifests without profile metadata.
const vendor = new URL("vendor/mochi2d/", root);
const runtime = await readFile(new URL("runtime.js", vendor), "utf8");
const renderer = {
  "../host/avatar-contract.mjs": contract,
  "../host/avatar-presets.mjs": "module.exports = " + JSON.stringify({ DEFAULT_REACTIONS, DEFAULT_AUTO_GESTURES }) + ";",
  "./framing.mjs": framing,
  "./performance.mjs": await portable("avatar/performance.mjs"),
  "./mochi.mjs": await portable("avatar/mochi.mjs"),
  "./stage.mjs": await portable("avatar/stage.mjs"),
};
const worker = runtime + "\n(() => {\n" +
  loader(renderer, "./stage.mjs", 'throw Error("Unknown Worker module " + id);') + "\n})();\n";
new vm.Script(worker, { filename: "lib/avatar-mochi-worker.js" });
new vm.Script(bundle, { filename: "lib/client.js" });
await mkdir(new URL("lib/", root), { recursive: true });
await Promise.all([
  writeFile(new URL("lib/client.js", root), bundle),
  writeFile(new URL("lib/avatar-mochi-worker.js", root), worker),
  copyFile(new URL("LICENSE", vendor), new URL("lib/Mochi2D-LICENSE.txt", root)),
]);

// npm silently omits missing files from the package allowlist.
if (process.argv.includes("--release")) {
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  for (const path of [pkg.main, ...pkg.files.filter(file => !file.includes("*"))]) {
    const entry = await stat(new URL(path, root));
    if (!entry.isFile() || !entry.size) throw Error("Invalid release file " + path);
  }
}
