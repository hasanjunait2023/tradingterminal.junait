"""Bench close retry: a requote must not abort the bench or leave a position open."""
from types import SimpleNamespace

from tt_engine.bench import close_with_retry


class FakeWorker:
    def __init__(self, results):
        self.results = list(results)
        self.calls = []

    def call(self, name, ticket):
        self.calls.append((name, ticket))
        return self.results.pop(0)


def res(ok, retcode):
    return SimpleNamespace(ok=ok, retcode=retcode, message="")


def test_close_retries_requote_then_succeeds():
    w = FakeWorker([res(False, 10004), res(False, 10004), res(True, 10009)])
    out, codes = close_with_retry(w, 123)
    assert out.ok and codes == [10004, 10004, 10009]
    assert len(w.calls) == 3


def test_close_does_not_retry_other_failures():
    w = FakeWorker([res(False, 10016)])
    out, codes = close_with_retry(w, 123)
    assert not out.ok and codes == [10016] and len(w.calls) == 1


def test_close_gives_up_after_attempts():
    w = FakeWorker([res(False, 10004)] * 5)
    out, codes = close_with_retry(w, 123)
    assert not out.ok and len(codes) == 5
