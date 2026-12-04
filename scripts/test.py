"""Run the repository's regression tests from any working directory."""

import argparse
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--javascript", action="store_true", help="Run extension tests only")
    group.add_argument("--python", action="store_true", help="Run bridge tests only")
    args = parser.parse_args()
    if not args.python:
        files = sorted((ROOT / "tests/javascript").glob("test_*.js"))
        if not files:
            raise SystemExit("No JavaScript tests found")
        result = subprocess.run(["node", "--test", *map(str, files)], cwd=ROOT)
        if result.returncode:
            return result.returncode
    if not args.javascript:
        return subprocess.run([sys.executable, "-m", "pytest", "-q"], cwd=ROOT).returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
