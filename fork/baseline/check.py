#!/usr/bin/env python3
# check.py <node's bin folder> <packages folder, or -> <test file>...: a task's hidden check, run with python3 -I inside the
# walled unit fork/baseline/run.mjs starts for it (a dynamic user, no network). On stdin, one tar root made with git archive
# from the task's own repository: tree/ (the parent's files), agent.patch (what the agent changed, as git diffs it against
# the parent: the agent's work reaches the check through git apply alone) and hidden/ (the merge commit's test files). The
# agent's change goes onto the parent and the hidden tests over it; then they run. Stdout ends with the reporter's lines
# between two copies of a mark made after the tests ended, so nothing they print can pass for one.
# Python's tarfile, not GNU tar: the unit's seccomp filter (RestrictSUIDSGID, which DynamicUser brings) makes tar 1.35's
# every file creation fail with ENOSYS.
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import uuid

# A test file whose processes outlive it keeps node --test waiting past any test's own timeout (a bug that leaves them
# behind does just that): the whole run gets this long, then its process group goes, and what was reported counts.
RUN_LIMIT = 15 * 60


def stop(group):
    """The tests' process group gone, what they left behind with it."""
    try:
        os.killpg(group, signal.SIGKILL)
    except ProcessLookupError:
        pass


def overlay(hidden, tree):
    """The hidden files over the tree, replacing whatever the agent left at their paths or above them, link or file."""
    for source in sorted(path for path in hidden.rglob("*") if not path.is_dir()):
        relative = source.relative_to(hidden)
        target = tree
        for part in relative.parts[:-1]:
            target = target / part
            if target.is_symlink() or (target.exists() and not target.is_dir()):
                target.unlink()
            target.mkdir(exist_ok=True)
        target = target / relative.name
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        elif target.is_symlink() or target.exists():
            target.unlink()
        shutil.copy2(source, target, follow_symlinks=False)


def main():
    node, packages, *files = sys.argv[1:]
    here = pathlib.Path(__file__).resolve().parent
    env = {**os.environ, "PATH": f"{node}:/usr/bin:/bin"}
    # Started under a test runner (fork/baseline/check.test.ts), node --test would report to it rather than to the reporter.
    env.pop("NODE_TEST_CONTEXT", None)
    with tempfile.TemporaryDirectory() as folder:
        work = pathlib.Path(folder)
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
            archive.extractall(work, filter="tar")
        tree = work / "tree"
        patch = work / "agent.patch"
        if patch.stat().st_size > 0:
            applied = subprocess.run(["git", "apply", "--whitespace=nowarn", str(patch)], cwd=tree, env=env)
            if applied.returncode != 0:
                print("check: the agent's change doesn't apply to the parent", file=sys.stderr)
                return 3
        overlay(work / "hidden", tree)
        if packages != "-":
            modules = tree / "node_modules"
            if modules.is_dir() and not modules.is_symlink():
                shutil.rmtree(modules)
            elif modules.is_symlink() or modules.exists():
                modules.unlink()
            modules.symlink_to(pathlib.Path(packages) / "node_modules")
        # The verdict comes from the reporter on node's own stdout: a test file's stdout goes to node, never there, and no
        # file the patched code could write stands in for it (the runner's output is reached only through /proc).
        tests = subprocess.Popen(
            ["node", "--test", "--test-concurrency=1", "--test-timeout=300000"]
            + [f"--test-reporter={here / 'reporter.mjs'}", "--test-reporter-destination=stdout", *files],
            cwd=tree,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            said, _ = tests.communicate(timeout=RUN_LIMIT)
            # node --test exits 0 or 1 when it finished; anything else (a signal, the wall's memory cap) cut it short.
            if tests.returncode < 0:
                print(f"check: node ended: signal {signal.Signals(-tests.returncode).name}", file=sys.stderr)
            elif tests.returncode not in (0, 1):
                print(f"check: node ended: exit {tests.returncode}", file=sys.stderr)
        except subprocess.TimeoutExpired:
            print(f"check: the tests ran past {RUN_LIMIT} s; what they reported by then counts", file=sys.stderr)
            stop(tests.pid)
            said, _ = tests.communicate()
        stop(tests.pid)
        mark = str(uuid.uuid4())
        sys.stdout.write(f"{mark}\n{said.decode('utf-8', 'replace')}{mark}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
