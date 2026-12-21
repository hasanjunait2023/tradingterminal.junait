import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_REPO_TMP = Path(__file__).resolve().parents[1] / ".pytest_tmp"


def pytest_configure(config: object) -> None:
    # Redirect basetemp away from the system Temp folder.
    # pytest's pathlib cleanup scans Temp/pytest-of-<user>/ and raises
    # PermissionError when any child is locked by a running process.
    _REPO_TMP.mkdir(exist_ok=True)
    config.option.basetemp = _REPO_TMP  # type: ignore[attr-defined]
