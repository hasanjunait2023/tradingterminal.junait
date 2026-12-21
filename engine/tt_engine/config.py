"""Settings file and data folder. The settings file holds accounts, groups, risk ceilings and
AI providers; it never holds passwords or API keys (those live in the OS credential store)."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Literal, Optional

from pydantic import BaseModel, Field

from .models import AccountConfig, RiskProfile


def data_dir() -> Path:
    if os.environ.get("TT_DATA_DIR"):
        p = Path(os.environ["TT_DATA_DIR"])
    elif sys.platform == "win32" and os.environ.get("LOCALAPPDATA"):
        p = Path(os.environ["LOCALAPPDATA"]) / "TradingTerminal"
    else:
        p = Path.home() / ".trading-terminal"
    p.mkdir(parents=True, exist_ok=True)
    return p


class GroupMember(BaseModel):
    account_id: str
    weight: float = Field(1.0, gt=0, le=10)


class AIProviderConfig(BaseModel):
    id: str
    kind: Literal["openai_compatible", "anthropic", "cli"] = "openai_compatible"
    label: str = ""
    base_url: str = ""  # OpenAI https://api.openai.com/v1, OpenRouter https://openrouter.ai/api/v1,
    # Ollama http://127.0.0.1:11434/v1, Gemini https://generativelanguage.googleapis.com/v1beta/openai,
    # or your own proxy
    model: str = ""
    key_ref: str = ""  # credential store key for the API key; empty for Ollama
    command: str = ""  # kind=cli: a local CLI that uses your subscription login (e.g. "claude -p")
    max_output_tokens: int = 4096
    vision: bool = True
    native_tools: bool = True  # False: use the text tool protocol (any model, CLI subscriptions)
    price_in_per_mtok: float = 0.0  # USD per 1M input tokens, for the monthly budget cap
    price_out_per_mtok: float = 0.0


class AIConfig(BaseModel):
    providers: list[AIProviderConfig] = Field(default_factory=list)
    default_provider: str = ""
    monthly_budget_usd: float = 0.0  # 0 = no cap
    language: str = "bn"


class RithmicConfig(BaseModel):
    """Rithmic market data for CME futures order flow (read-only; the app never trades through it).
    The password lives in Windows Credential Manager under password_ref, never in this file."""
    enabled: bool = False
    user: str = ""
    system_name: str = "Rithmic Paper Trading"  # or your prop firm's system, e.g. "Apex", "TopstepTrader"
    url: str = "rituz00100.rithmic.com:443"     # test gateway; production URLs come after Rithmic's conformance test
    app_name: str = ""                           # the app name Rithmic approves for you in conformance
    app_version: str = "1.0"
    password_ref: str = "rithmic:password"


class RemoteConfig(BaseModel):
    """Browser and phone access through Tailscale (docs/REMOTE.md). Off until Junait turns it on."""
    enabled: bool = False
    port: int = Field(8790, ge=1024, le=65535)  # 127.0.0.1 only; `tailscale serve` publishes it in the tailnet
    allow_trading: bool = False                  # orders from remote devices (the kill switch always works)
    session_days: int = Field(30, ge=1, le=90)
    host: str = ""  # the PC's Tailscale name, e.g. junait-pc.tail1234.ts.net; requests must come from it


class Settings(BaseModel):
    version: int = 1
    accounts: list[AccountConfig] = Field(default_factory=list)
    groups: dict[str, list[GroupMember]] = Field(default_factory=dict)
    risk_ceiling: RiskProfile = Field(default_factory=RiskProfile)
    ai: AIConfig = Field(default_factory=AIConfig)
    rithmic: RithmicConfig = Field(default_factory=RithmicConfig)
    remote: RemoteConfig = Field(default_factory=RemoteConfig)
    engine_port: int = 0  # 0 = pick a free port at start

    def account(self, account_id: str) -> AccountConfig:
        for a in self.accounts:
            if a.id == account_id:
                return a
        raise KeyError(f"no account {account_id}")


def default_settings() -> Settings:
    return Settings(
        accounts=[AccountConfig(id="paper", name="Paper (simulator)", color="#3fb68b", platform="sim", kind="demo",
                                broker="Simulator")],
        ai=AIConfig(
            providers=[
                AIProviderConfig(id="ollama", label="Ollama (local, free)", base_url="http://127.0.0.1:11434/v1",
                                 model="qwen2.5:14b", vision=False),
                AIProviderConfig(id="claude-cli", kind="cli", label="Claude subscription (Claude Code CLI)",
                                 command="claude -p --output-format text --tools \"\"", native_tools=False, vision=False),
                AIProviderConfig(id="custom", label="My proxy (OpenAI-compatible)", base_url="http://127.0.0.1:8080/v1",
                                 model="", key_ref="ai:custom"),
                AIProviderConfig(id="openrouter", label="OpenRouter", base_url="https://openrouter.ai/api/v1",
                                 model="openrouter/auto", key_ref="ai:openrouter"),
                AIProviderConfig(id="openai", label="OpenAI", base_url="https://api.openai.com/v1", model="gpt-4.1",
                                 key_ref="ai:openai"),
                AIProviderConfig(id="anthropic", kind="anthropic", label="Anthropic", base_url="https://api.anthropic.com",
                                 model="claude-sonnet-5-5", key_ref="ai:anthropic"),
            ],
            default_provider="ollama",
        ),
    )


def settings_path(base: Optional[Path] = None) -> Path:
    return (base or data_dir()) / "settings.json"


def load_settings(path: Optional[Path] = None) -> Settings:
    p = path or settings_path()
    if not p.exists():
        s = default_settings()
        save_settings(s, p)
        return s
    return Settings.model_validate(json.loads(p.read_text(encoding="utf-8")))


def save_settings(s: Settings, path: Optional[Path] = None) -> None:
    p = path or settings_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(s.model_dump_json(indent=2), encoding="utf-8")
    tmp.replace(p)
