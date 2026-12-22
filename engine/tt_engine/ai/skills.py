"""Skills: markdown playbooks the agent loads before a task (market analysis, indicator building, ...).

Built-in skills ship as ai/skills/*.md with front matter (name, description, when_to_use, tools, version).
Junait's edits are stored in SQLite as versions: every save is a new version, any version can be restored
(as a new version), and "reset" goes back to the built-in text, also as a new version, so nothing is lost.
He can also add his own skills; those can be deleted.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Optional

from ..db import Store, now_ms
from .common import ensure_schema, tx

SKILL_DIR = Path(__file__).parent / "skills"
MAX_SKILL = 50_000
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,47}$")
FRONT_KEYS = ("name", "description", "when_to_use", "tools", "version")


def parse_skill(text: str) -> tuple[dict[str, Any], str]:
    """Front matter between --- lines (simple `key: value`), then the markdown body."""
    meta: dict[str, Any] = {}
    body = text
    m = re.match(r"\s*---\s*\n(.*?)\n---\s*\n?(.*)\Z", text or "", re.S)
    if m:
        body = m.group(2)
        for line in m.group(1).splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            k, v = k.strip().lower(), v.strip()
            if k == "tools":
                v = v.strip("[]")
                meta[k] = [t.strip().strip("'\"") for t in v.split(",") if t.strip()]
            elif k == "version":
                try:
                    meta[k] = int(v)
                except ValueError:
                    meta[k] = 1
            elif k in FRONT_KEYS:
                meta[k] = v.strip("'\"")
    meta.setdefault("tools", [])
    return meta, body.strip()


def builtin_skills() -> dict[str, str]:
    out: dict[str, str] = {}
    for p in sorted(SKILL_DIR.glob("*.md")):
        text = p.read_text(encoding="utf-8")
        meta, _ = parse_skill(text)
        out[meta.get("name") or p.stem] = text
    return out


class SkillStore:
    def __init__(self, store: Store):
        ensure_schema(store)
        self.store = store
        self._builtin = builtin_skills()

    def _latest(self, name: str) -> Optional[dict[str, Any]]:
        return self.store.one("SELECT * FROM ai_skill_versions WHERE name=? ORDER BY version DESC LIMIT 1", (name,))

    def names(self) -> list[str]:
        user = [r["name"] for r in self.store.query("SELECT DISTINCT name FROM ai_skill_versions")]
        return sorted(set(self._builtin) | set(user))

    def get(self, name: str) -> Optional[dict[str, Any]]:
        row = self._latest(name)
        builtin = self._builtin.get(name)
        if row is None and builtin is None:
            return None
        text = row["body"] if row else builtin
        meta, body = parse_skill(text or "")
        return {"name": name, "description": meta.get("description", ""), "when_to_use": meta.get("when_to_use", ""),
                "tools": meta.get("tools", []), "skill_version": meta.get("version", 1), "text": text, "body": body,
                "builtin": builtin is not None, "modified": row is not None and row["body"] != builtin,
                "version": row["version"] if row else 0, "updated_ms": row["created_ms"] if row else None}

    def list(self) -> list[dict[str, Any]]:
        out = []
        for n in self.names():
            s = self.get(n)
            if s:
                out.append({k: v for k, v in s.items() if k not in ("text", "body")})
        return out

    def _validate(self, name: str, text: str) -> None:
        if not NAME_RE.match(name or ""):
            raise ValueError("skill name: lowercase letters, digits and dashes (2-48 chars)")
        if len(text.encode("utf-8")) > MAX_SKILL:
            raise ValueError("a skill is limited to 50 KB")
        meta, body = parse_skill(text)
        if not body:
            raise ValueError("the skill has no body")
        if meta.get("name") and meta["name"] != name:
            raise ValueError(f"front matter name '{meta['name']}' does not match '{name}'")

    def _add(self, name: str, text: str, source: str) -> dict[str, Any]:
        with tx(self.store):
            row = self.store.one("SELECT MAX(version) AS v FROM ai_skill_versions WHERE name=?", (name,))
            v = (row["v"] or 0) + 1 if row else 1
            if v == 1 and name in self._builtin and source != "builtin":
                # keep the shipped text as version 1 so the history shows what changed
                self.store.execute("INSERT INTO ai_skill_versions(name,version,body,source,created_ms) VALUES(?,?,?,?,?)",
                                   (name, 1, self._builtin[name], "builtin", now_ms()))
                v = 2
            self.store.execute("INSERT INTO ai_skill_versions(name,version,body,source,created_ms) VALUES(?,?,?,?,?)",
                               (name, v, text, source, now_ms()))
        return self.get(name)  # type: ignore[return-value]

    def save(self, name: str, text: str) -> dict[str, Any]:
        self._validate(name, text)
        cur = self.get(name)
        if cur and cur["text"] == text:
            return cur  # no new version for an unchanged save
        return self._add(name, text, "user")

    def versions(self, name: str) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT version, source, created_ms, length(body) AS size, body FROM ai_skill_versions "
                                "WHERE name=? ORDER BY version DESC", (name,))
        if not rows and name in self._builtin:
            return [{"version": 0, "source": "builtin", "created_ms": None, "size": len(self._builtin[name]),
                     "body": self._builtin[name]}]
        return rows

    def revert(self, name: str, version: int) -> Optional[dict[str, Any]]:
        row = self.store.one("SELECT body FROM ai_skill_versions WHERE name=? AND version=?", (name, version))
        if row is None:
            return None
        return self._add(name, row["body"], f"revert:{version}")

    def reset(self, name: str) -> Optional[dict[str, Any]]:
        if name not in self._builtin:
            return None
        cur = self.get(name)
        if cur and not cur["modified"]:
            return cur
        return self._add(name, self._builtin[name], "reset")

    def delete(self, name: str) -> bool:
        """Only skills he added himself; built-ins can be reset but not removed."""
        if name in self._builtin:
            raise ValueError("built-in skills can be reset, not deleted")
        return self.store.execute("DELETE FROM ai_skill_versions WHERE name=?", (name,)).rowcount > 0

    def index_text(self, limit_chars: int = 2500) -> str:
        lines = []
        for s in self.list():
            line = f"- {s['name']}: {s['description']}" + (f" Use when: {s['when_to_use']}" if s["when_to_use"] else "")
            lines.append(line[:300])
        text = "\n".join(lines)
        return text[:limit_chars]
