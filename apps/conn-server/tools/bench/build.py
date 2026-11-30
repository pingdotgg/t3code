"""Build the release in a fresh target directory and emit comparable size and time metrics."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("target_dir", type=Path, help="new or empty Cargo target directory")
args = parser.parse_args()
target = args.target_dir.resolve()
if target.exists() and any(target.iterdir()):
    parser.error("a clean build requires a new or empty target directory")

root = Path(__file__).resolve().parents[2]
triple = "x86_64-unknown-linux-musl"
env = dict(os.environ, CARGO_TARGET_DIR=str(target), CC_x86_64_unknown_linux_musl="musl-gcc")
start = time.monotonic()
subprocess.run(
    ["cargo", "build", "--locked", "--release", "-j4", "--target", triple, "-p", "conn-server"],
    cwd=root, env=env, check=True,
)
elapsed = time.monotonic() - start
binary = target / triple / "release" / "conn-server"
lines = {}
for manifest in sorted((root / "crates").glob("*/Cargo.toml")):
    crate = manifest.parent
    lines[crate.name] = sum(len(path.read_bytes().splitlines()) for path in crate.rglob("*.rs"))
print(json.dumps(dict(buildSeconds=elapsed, binaryBytes=binary.stat().st_size, rustLines=lines)))
