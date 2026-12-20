// Rebuild the pinned, self-contained vendor prefix from a local source checkout.
// Normal builds read vendor/mochi2d directly and do not need esbuild or npm.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("../vendor/mochi2d/", import.meta.url);
if (!process.env.MOCHI2D_DIR) throw Error("请将 MOCHI2D_DIR 指向本地 Mochi2D 0.24.1 源码目录");
const cwd = await realpath(process.env.MOCHI2D_DIR);
const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
if (pkg.name !== "mochi2d" || pkg.version !== "0.24.1" || pkg.license !== "MIT")
  throw Error("需要 MIT 授权的 Mochi2D 0.24.1");
const entry = `
export {loadMoc} from "./src/core/moc/model";
export {ModelInstance} from "./src/core/eval/instance";
export {ModelRenderer} from "./src/render/model/model-renderer";
export {AnimationValues} from "./src/anim/values";
export {parseMotion} from "./src/anim/motion";
export {MotionQueue} from "./src/anim/motion-queue";
export {parsePhysics,PhysicsRig} from "./src/anim/physics";
`;
const result = spawnSync(process.env.ESBUILD_BINARY_PATH || "esbuild", [
  "--bundle", "--format=iife", "--platform=browser", "--target=es2022",
  "--global-name=Mochi2D", "--legal-comments=inline", "--sourcefile=mochi-entry.js",
  "--banner:js=/*! Mochi2D 0.24.1 (MIT) including musl and Sun math code. See lib/Mochi2D-LICENSE.txt and THIRD_PARTY_NOTICES.md. */",
], { cwd, input: entry, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
if (result.error) throw result.error;
if (result.status !== 0) throw Error("Mochi2D 构建失败");
await mkdir(root, { recursive: true });
await writeFile(new URL("runtime.js", root), result.stdout);
await copyFile(join(cwd, "LICENSE"), new URL("LICENSE", root));
