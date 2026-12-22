"""Keep Windows from going to sleep while any position is open.

The engine manages things only it can do while running (risk checks, the no-stop-loss alarm,
later trailing and break-even). If the PC sleeps with a position open, all of that stops. While
`update(True)` is in force we ask Windows not to sleep (SetThreadExecutionState with
ES_CONTINUOUS | ES_SYSTEM_REQUIRED); the screen may still turn off. When the accounts are flat we
release the request. On other systems every call is a no-op.

This does not stop a sleep Junait starts himself (Start > Sleep, closing a laptop lid) or a
Windows Update restart; docs/PC_SETUP_AGENT.md covers active hours and power settings.

Call `update()` from the engine's poll loop (one thread: the asyncio loop thread). The request is
tied to the calling thread, so it is always set and cleared from that same thread.
"""
from __future__ import annotations

import logging
import sys
import threading
from typing import Any, Callable, Optional

log = logging.getLogger(__name__)

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


def _default_setter() -> Optional[Callable[[int], int]]:
    if sys.platform != "win32":
        return None
    try:
        import ctypes

        fn = ctypes.windll.kernel32.SetThreadExecutionState  # type: ignore[attr-defined]
        fn.argtypes = [ctypes.c_uint32]
        fn.restype = ctypes.c_uint32
        return fn
    except Exception as e:  # noqa: BLE001
        log.warning("keep-awake unavailable: %s", e)
        return None


class KeepAwake:
    def __init__(self, setter: Optional[Callable[[int], int]] = None, use_default: bool = True) -> None:
        self._setter = setter if setter is not None else (_default_setter() if use_default else None)
        self.active = False
        self._thread: Optional[int] = None
        self.failures = 0

    @property
    def supported(self) -> bool:
        return self._setter is not None

    def _set(self, flags: int) -> bool:
        if self._setter is None:
            return False
        try:
            ok = bool(self._setter(flags))  # returns the previous state, 0 on failure
        except Exception as e:  # noqa: BLE001
            ok = False
            log.warning("SetThreadExecutionState failed: %s", e)
        if not ok:
            self.failures += 1
        return ok

    def update(self, exposed: Any) -> bool:
        """`exposed` truthy = at least one open position (or anything else that must not sleep).
        Returns whether the keep-awake request is now in force. Never raises."""
        want = bool(exposed)
        try:
            if want and not self.active and self.failures < 5:  # stop retrying a call that keeps failing
                if self._set(ES_CONTINUOUS | ES_SYSTEM_REQUIRED):
                    self.active, self._thread = True, threading.get_ident()
                    log.info("keep-awake on: positions are open")
            elif not want and self.active:
                self.release()
        except Exception as e:  # noqa: BLE001 - never break the poll loop
            log.warning("keep-awake update failed: %s", e)
        return self.active

    def release(self) -> None:
        if not self.active:
            return
        if self._thread is not None and self._thread != threading.get_ident():
            # the request belongs to another thread; that thread ending also clears it
            log.info("keep-awake release from another thread; cleared when the engine thread ends")
        self._set(ES_CONTINUOUS)
        self.active, self._thread = False, None
        log.info("keep-awake off: accounts are flat")

    def status(self) -> dict[str, Any]:
        return {"supported": self.supported, "active": self.active, "failures": self.failures}


_GLOBAL = KeepAwake()


def update(exposed: Any) -> bool:
    """Module-level entry for the engine's poll loop."""
    return _GLOBAL.update(exposed)


def release() -> None:
    _GLOBAL.release()


def status() -> dict[str, Any]:
    return _GLOBAL.status()
