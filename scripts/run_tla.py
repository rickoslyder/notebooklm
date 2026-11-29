#!/usr/bin/env python3
"""
TLA+ Model Checker Runner (Pinned Immutable tla2tools-v1.7.4.jar)

Verifies:
  1. tla2tools-v1.7.4.jar SHA256 matches the immutable pinned hash.
  2. Every *_Fixed.cfg model passes TLC with exit code 0 and ZERO dead actions
     under `-coverage 1`.
  3. Every *_Buggy*.cfg model fails TLC with exit code 12 on its exact expected
     non-TypeOK safety invariant.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

EXPECTED_JAR_SHA256 = (
    "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)

REPO_ROOT = Path(__file__).resolve().parent.parent
TLA_DIR = REPO_ROOT / "formal" / "tla"


@dataclass(frozen=True)
class TlaCheckCase:
    spec: str
    cfg: str
    expect_rc: int
    expected_violated_invariant: str | None = None
    expected_actions: tuple[str, ...] = ()


CASES: tuple[TlaCheckCase, ...] = (
    TlaCheckCase(
        spec="BrowserSessionLifecycle.tla",
        cfg="BrowserSessionLifecycle_Fixed.cfg",
        expect_rc=0,
        expected_actions=(
            "BeginStartSession",
            "BeginReplaceSession",
            "ConcurrentSameIdCaller",
            "FinishReplaceClose",
            "BeginContextLaunch",
            "FailContextLaunch",
            "FinishContextLaunch",
            "CompleteStartSession",
            "EvictActiveSession",
            "ReleaseContextModeSwitch",
            "BeginShutdown",
            "AbortPendingOnShutdown",
            "FinishShutdown",
            "TerminalStutter",
        ),
    ),
    TlaCheckCase(
        spec="BrowserSessionLifecycle.tla",
        cfg="BrowserSessionLifecycle_BuggyNoReserve.cfg",
        expect_rc=12,
        expected_violated_invariant="CapacityBound",
    ),
    TlaCheckCase(
        spec="BrowserSessionLifecycle.tla",
        cfg="BrowserSessionLifecycle_BuggyNoSingleFlight.cfg",
        expect_rc=12,
        expected_violated_invariant="SingleSharedContext",
    ),
    TlaCheckCase(
        spec="BrowserSessionLifecycle.tla",
        cfg="BrowserSessionLifecycle_BuggyShutdownRace.cfg",
        expect_rc=12,
        expected_violated_invariant="NoOrphanAfterShutdown",
    ),
    TlaCheckCase(
        spec="BrowserSessionLifecycle.tla",
        cfg="BrowserSessionLifecycle_BuggySameIdReplacement.cfg",
        expect_rc=12,
        expected_violated_invariant="NoDuplicateSessionInstance",
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_Fixed.cfg",
        expect_rc=0,
        expected_actions=(
            "BeginAuth",
            "PrepareWrite",
            "CheckEpoch",
            "RenameToDisk",
            "ClearAuth",
            "ExternalCorruption",
            "ReadOrDetectCorrupt",
            "QuarantineRename",
        ),
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_BuggyNonAtomicWrite.cfg",
        expect_rc=12,
        expected_violated_invariant="NoTornRead",
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_BuggyStaleEpochOverwrite.cfg",
        expect_rc=12,
        expected_violated_invariant="NoStaleAuthOverwrite",
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_BuggyEpochRenameWindow.cfg",
        expect_rc=12,
        expected_violated_invariant="NoStaleAuthOverwrite",
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_BuggyCorruptCrash.cfg",
        expect_rc=12,
        expected_violated_invariant="AtomicRecovery",
    ),
    TlaCheckCase(
        spec="AuthAndLibraryPersistence.tla",
        cfg="AuthAndLibraryPersistence_BuggyQuarantineRace.cfg",
        expect_rc=12,
        expected_violated_invariant="NoQuarantineClobber",
    ),
)


def resolve_jar() -> Path:
    candidates: list[Path] = []
    env_jar = os.environ.get("TLA2TOOLS_JAR")
    if env_jar:
        candidates.append(Path(env_jar))
    candidates.append(Path.home() / ".local" / "share" / "tla" / "tla2tools-v1.7.4.jar")
    candidates.append(Path("/usr/local/share/tla/tla2tools-v1.7.4.jar"))

    for path in candidates:
        if path.is_file():
            return path

    searched = ", ".join(str(p) for p in candidates)
    raise FileNotFoundError(f"Unable to locate tla2tools-v1.7.4.jar. Searched: {searched}")


def verify_jar_sha256(jar_path: Path) -> None:
    hasher = hashlib.sha256()
    with jar_path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            hasher.update(chunk)
    actual = hasher.hexdigest()
    if actual != EXPECTED_JAR_SHA256:
        raise ValueError(
            f"SHA256 mismatch for {jar_path}:\n"
            f"  expected: {EXPECTED_JAR_SHA256}\n"
            f"  actual:   {actual}"
        )


def resolve_java() -> str:
    env_java = os.environ.get("JAVA_BIN")
    if env_java and Path(env_java).is_file():
        return env_java
    found = shutil.which("java")
    if found:
        return found
    local_java = Path.home() / ".local" / "bin" / "java"
    if local_java.is_file():
        return str(local_java)
    raise FileNotFoundError("Unable to locate Java binary (set JAVA_BIN or install JRE 21).")


def parse_coverage_actions(output: str) -> dict[str, int]:
    """
    Parse TLC `-coverage 1` action summary lines:
      <ActionName line X, col Y to line A, col B of module M>: distinct:total
    """
    counts: dict[str, int] = {}
    pattern = re.compile(
        r"^<([A-Za-z0-9_]+)\s+line\s+\d+,\s+col\s+\d+\s+to\s+line\s+\d+,\s+col\s+\d+\s+of\s+module\s+[A-Za-z0-9_]+>:\s+(\d+):(\d+)"
    )
    for line in output.splitlines():
        m = pattern.match(line.strip())
        if m:
            action_name = m.group(1)
            total = int(m.group(3))
            counts[action_name] = counts.get(action_name, 0) + total
    return counts


def parse_state_counts(output: str) -> tuple[int | None, int | None]:
    m = re.search(
        r"(\d+)\s+states generated,\s+(\d+)\s+distinct states found", output
    )
    if not m:
        return None, None
    return int(m.group(1)), int(m.group(2))


def run_case(java_bin: str, jar_path: Path, case: TlaCheckCase) -> tuple[bool, str]:
    spec_path = TLA_DIR / case.spec
    cfg_path = TLA_DIR / case.cfg
    if not spec_path.is_file() or not cfg_path.is_file():
        return False, f"Missing spec/cfg: {spec_path} / {cfg_path}"

    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="tlc-notebooklm-") as metadir:
        cmd = [
            java_bin,
            "-XX:+UseParallelGC",
            "-cp",
            str(jar_path),
            "tlc2.TLC",
            "-workers",
            "auto",
            "-cleanup",
            "-metadir",
            metadir,
            "-coverage",
            "1",
            "-config",
            str(cfg_path),
            str(spec_path),
        ]
        proc = subprocess.run(
            cmd,
            cwd=str(TLA_DIR),
            capture_output=True,
            text=True,
            timeout=120,
        )
    elapsed = time.monotonic() - t0
    combined = proc.stdout + "\n" + proc.stderr
    generated, distinct = parse_state_counts(combined)

    if proc.returncode != case.expect_rc:
        return (
            False,
            f"FAIL {case.cfg}: expected rc={case.expect_rc}, got rc={proc.returncode} ({elapsed:.2f}s)\n{combined}",
        )

    if case.expect_rc == 0:
        if "Model checking completed. No error has been found." not in combined:
            return (
                False,
                f"FAIL {case.cfg}: rc=0 but TLC did not report clean completion\n{combined}",
            )
        cov = parse_coverage_actions(combined)
        dead_actions = [name for name, count in cov.items() if count == 0]
        missing_expected = [
            name for name in case.expected_actions if cov.get(name, 0) == 0
        ]
        if dead_actions or missing_expected:
            return (
                False,
                f"FAIL {case.cfg}: dead/unreached actions detected! "
                f"dead={dead_actions}, missing_expected={missing_expected}, cov={cov}\n{combined}",
            )
        return (
            True,
            f"PASS {case.cfg}: rc=0, generated={generated}, distinct={distinct}, "
            f"actions_covered={len(case.expected_actions)}/{len(case.expected_actions)} (0 dead), {elapsed:.2f}s",
        )

    # Expected failure case (buggy model)
    expected_inv = case.expected_violated_invariant
    assert expected_inv is not None
    if expected_inv == "TypeOK":
        return False, f"FAIL {case.cfg}: buggy model must not target TypeOK"
    needle = f"Invariant {expected_inv} is violated."
    if needle not in combined:
        return (
            False,
            f"FAIL {case.cfg}: expected '{needle}' in TLC output, got:\n{combined}",
        )
    return (
        True,
        f"PASS {case.cfg}: rc=12, caught expected invariant '{expected_inv}', "
        f"generated={generated}, distinct={distinct}, {elapsed:.2f}s",
    )


def main() -> int:
    jar_path = resolve_jar()
    verify_jar_sha256(jar_path)
    java_bin = resolve_java()

    print(f"TLA+ JAR verified: {jar_path} (sha256={EXPECTED_JAR_SHA256[:16]}...)")
    print(f"Java runtime: {java_bin}")

    failures = 0
    t_start = time.monotonic()
    for case in CASES:
        ok, msg = run_case(java_bin, jar_path, case)
        print(msg)
        if not ok:
            failures += 1

    total_elapsed = time.monotonic() - t_start
    if failures > 0:
        print(f"\nTLA+ suite FAILED: {failures}/{len(CASES)} cases failed ({total_elapsed:.2f}s).")
        return 1

    fixed_count = sum(1 for c in CASES if c.expect_rc == 0)
    buggy_count = len(CASES) - fixed_count
    print(
        f"\nTLA+ suite PASSED: {len(CASES)}/{len(CASES)} cases verified "
        f"({fixed_count} fixed w/ 0 dead actions + {buggy_count} buggy negative controls) in {total_elapsed:.2f}s."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
