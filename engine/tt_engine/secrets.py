"""Secrets live in the OS credential store (Windows Credential Manager, DPAPI-encrypted).

The engine can write a secret and say whether one exists; no API ever returns a secret.
"""
from __future__ import annotations

from typing import Optional

SERVICE = "TradingTerminal"


def _kr():
    import keyring  # imported lazily so tests run without a backend

    return keyring


def set_secret(ref: str, value: str) -> None:
    if not ref or not value:
        raise ValueError("ref and value are required")
    _kr().set_password(SERVICE, ref, value)


def get_secret(ref: str) -> Optional[str]:
    if not ref:
        return None
    try:
        return _kr().get_password(SERVICE, ref)
    except Exception:  # noqa: BLE001 - no backend available
        return None


def has_secret(ref: str) -> bool:
    return bool(get_secret(ref))


def delete_secret(ref: str) -> None:
    try:
        _kr().delete_password(SERVICE, ref)
    except Exception:  # noqa: BLE001
        pass
