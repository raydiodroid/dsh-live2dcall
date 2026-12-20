"""Check the Mochi2D package and import it with the installed Mac app's public DSH modules.
No Desktop process, profile, network connection or audio device is opened.
"""
import argparse
import json
import os
from pathlib import Path
import struct
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((HERE / "package.json").read_text())
DEFAULT = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"
MODULES = (
    "@deepseek-ai/schemastery", "@deepseek-ai/dsh-storage-domain",
    "@deepseek-ai/dsh-storage", "@deepseek-ai/cordis", "@deepseek-ai/cosmokit",
    "@standard-schema/spec", "zod", "@deepseek-ai/dsh-session", "@deepseek-ai/dsh-llm",
    "@deepseek-ai/dsh-brand", "@deepseek-ai/dsh-scope", "@deepseek-ai/dsh-util-values",
    "@deepseek-ai/dsh-typert-protocol", "@deepseek-ai/dsh-util-crypto",
    "@deepseek-ai/dsh-timeout", "@deepseek-ai/dsh-error",
)


def latest_package():
    filename = f"{MANIFEST['name']}-{MANIFEST['version']}.tgz"
    candidates = [HERE / "dist" / filename, HERE / filename]
    latest = max((p for p in candidates if p.is_file()),
                 key=lambda p: p.stat().st_mtime_ns, default=None)
    if latest is None:
        raise FileNotFoundError(f"Missing {filename}. Run npm pack first.")
    return latest


def check_files(root):
    manifest = json.loads((root / "package.json").read_text())
    if (manifest["name"] != "dsh-live2dcall" or manifest["version"] != MANIFEST["version"]
            or manifest.get("license") != "Apache-2.0"):
        raise ValueError("Unexpected package name, version or license")
    expected = {
        "package.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "README.md", "README.zh-CN.md",
        "cordis.patch.yml", "lib/client.js", "lib/avatar-mochi-worker.js",
        "lib/Mochi2D-LICENSE.txt",
    }
    expected.update("src/host/" + p.name for p in (HERE / "src/host").glob("*.mjs"))
    actual = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
    if expected != actual:
        raise ValueError(f"Missing or unexpected package files: {sorted(expected ^ actual)}")

    for name, source in (
        ("LICENSE", "LICENSE"),
        ("THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"),
        ("lib/Mochi2D-LICENSE.txt", "vendor/mochi2d/LICENSE"),
    ):
        if (root / name).read_bytes() != (HERE / source).read_bytes():
            raise ValueError("Incorrect license or notices in " + name)

    worker = (root / "lib/avatar-mochi-worker.js").read_bytes()
    runtime = (HERE / "vendor/mochi2d/runtime.js").read_bytes()
    if not runtime or not worker.startswith(runtime) or b"self.onmessage" not in worker:
        raise ValueError("Missing pinned Mochi2D runtime")
    forbidden = (b"Live2DCubismCore", b"CubismFramework", b"createPhysicsStep",
                 b"live2dcubismcore.min.js", b"lib/avatar-worker.js")
    for name in sorted(actual):
        if name.endswith((".js", ".mjs")):
            code = (root / name).read_bytes()
            if any(marker in code for marker in forbidden):
                raise ValueError(f"Unexpected Cubism code or reference in {name}")
    print("Verified Mochi2D runtime, package files and licenses", flush=True)


def copy_sdk(archive, dest):
    with archive.open("rb") as reader:
        _, size, _, length = struct.unpack("<IIII", reader.read(16))
        tree = json.loads(reader.read(length))
        data_offset = size + 8

        def visit(node, target):
            if "files" in node:
                for key, child in node["files"].items():
                    if key not in ("src", "types", "node_modules"):
                        visit(child, target / key)
            elif target.suffix in (".js", ".cjs", ".mjs", ".json"):
                target.parent.mkdir(parents=True, exist_ok=True)
                reader.seek(data_offset + int(node["offset"]))
                target.write_bytes(reader.read(node["size"]))

        modules = MODULES
        # DSH 0.3 moved the concrete Session into the store and data packages.
        sdk = tree["files"]["dsh"]["files"]["node_modules"]["files"]["@deepseek-ai"]["files"]
        if "dsh-session-store" in sdk:
            modules += ("@deepseek-ai/dsh-session-store", "@deepseek-ai/dsh-session-data")
        for name in modules:
            node = tree
            for key in ("dsh/node_modules/" + name).split("/"):
                node = node["files"][key]
            visit(node, dest / name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path, nargs="?",
                        help="Defaults to the newest current-version archive in dist/ or the repository root")
    parser.add_argument("--asar", type=Path, default=Path(DEFAULT))
    args = parser.parse_args()
    package = args.package or latest_package()
    print("Checking", package, flush=True)
    with tempfile.TemporaryDirectory(prefix="dsh-voice-package-") as directory:
        tmp = Path(directory)
        deps = tmp / "node_modules"
        root = deps / "dsh-live2dcall"
        with tarfile.open(package, "r:gz") as tgz:
            for entry in tgz:
                if entry.isdir():
                    continue
                name = Path(entry.name)
                if not entry.isfile() or name.parts[:1] != ("package",) or ".." in name.parts:
                    raise ValueError("Unexpected package path")
                target = root / name.relative_to("package")
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as output:
                    output.write(tgz.extractfile(entry).read())
        check_files(root)
        copy_sdk(args.asar, deps)
        smoke = tmp / "smoke.mjs"
        smoke.write_bytes((HERE / "scripts" / "sdk-smoke.mjs").read_bytes())
        env = {**os.environ, "DSH_HOME": str(tmp / "dsh-home")}
        subprocess.run(["node", str(smoke)], cwd=tmp, env=env, check=True)


if __name__ == "__main__":
    main()
