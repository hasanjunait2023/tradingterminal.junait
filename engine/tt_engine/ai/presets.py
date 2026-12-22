"""Ready-made AI providers: subscriptions through the official CLIs, API services and local servers.

Data and pure functions only (detection does network/PATH reads through injectable helpers). Every base URL, CLI
flag and model name below was checked against the provider's official docs on PRICE_CHECKED_ON; docs/AI_RESEARCH.md
lists the pages. Prices are USD per 1M tokens and change often: each one carries the date it was read. A price of 0
on a paid API means it was not published in a form we could confirm (it varies by model or plan): enter it in AI
settings, or the budget cap does not count that provider.

Groups
  subscription  the official CLI, logged in once by Junait himself on his PC (Claude Pro/Max, ChatGPT, Google, Copilot)
  api           an API key he types into the app (stored in Windows Credential Manager, never in settings.json)
  local         a model server on this PC (127.0.0.1 only, no key)
  router        a free-tier router on this PC (FreeLLMAPI): 127.0.0.1 only, its own unified key, but it forwards every
                prompt to the third-party free providers he added in it (the card says so before he adds it)

A preset's extra may carry: warning_en / warning_bn / badge (a note shown on the card and when it is picked),
not_for_routes (routes where it is not recommended when only "same as chat" put it there: the route gets a note),
hints {code: (en, bn)} (added to that error's explanation), free (no per-token cost even though it has a key),
key_prefix (what its keys start with), alt_base_urls (other default addresses detection also probes).
"""
from __future__ import annotations

import ipaddress
import re
from dataclasses import asdict, dataclass, field
from typing import Any, Optional
from urllib.parse import urlparse

from ..config import AIProviderConfig

PRICE_CHECKED_ON = "2026-12-22"
GROUPS = ("subscription", "api", "local", "router")
GROUP_LABELS = {"subscription": "Subscriptions (official CLI login)", "api": "API key", "local": "Local (this PC)",
                "router": "Free router (this PC, third-party free tiers)"}
PID_RE = re.compile(r"^[\w.-]{1,64}$")
# a model name never starts with "-": a CLI would read "--model --some-flag" as a second option
MODEL_RE = re.compile(r"^[A-Za-z0-9_~][\w.:/@+~-]{0,127}$")  # OpenRouter aliases start with ~
AZURE_HOST = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$")
AZURE_API_VERSION = "2024-10-21"  # the GA data-plane version in Microsoft's Azure OpenAI REST reference
API_VERSION_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(-preview)?$")


@dataclass(frozen=True)
class ModelChoice:
    id: str
    label: str = ""
    price_in: float = 0.0   # USD per 1M input tokens; 0 = free or not confirmed (see note)
    price_out: float = 0.0
    note: str = ""


@dataclass(frozen=True)
class Preset:
    id: str
    group: str
    label: str
    kind: str                      # openai_compatible | anthropic | cli
    base_url: str = ""
    model: str = ""                # the default model ("" = the CLI's own default)
    models: tuple[ModelChoice, ...] = ()
    needs_key: bool = False
    key_url: str = ""              # where he gets a key (official page)
    install_url: str = ""          # where he installs the CLI or server (official page)
    install_cmd: str = ""          # the official install command, for him to run
    login_cmd: str = ""            # what he runs once himself to log in
    cli_kind: str = ""
    url_mode: str = "fixed"        # fixed | local | custom | azure
    native_tools: bool = True
    vision: bool = True
    price_note: str = ""
    steps_en: tuple[str, ...] = ()
    steps_bn: tuple[str, ...] = ()
    extra: dict[str, Any] = field(default_factory=dict)

    def default_choice(self) -> Optional[ModelChoice]:
        return next((m for m in self.models if m.id == self.model), None)

    def public(self) -> dict[str, Any]:
        d = asdict(self)
        d["models"] = [asdict(m) for m in self.models]
        d["steps_en"], d["steps_bn"] = list(self.steps_en), list(self.steps_bn)
        d["group_label"] = GROUP_LABELS[self.group]
        d["price_checked_on"] = PRICE_CHECKED_ON
        return d


def M(id: str, pin: float = 0.0, pout: float = 0.0, note: str = "", label: str = "") -> ModelChoice:
    return ModelChoice(id=id, label=label or id, price_in=pin, price_out=pout, note=note)


CHECK = "check the current price on the provider's page"

PRESETS: tuple[Preset, ...] = (
    # ----- subscriptions through official CLIs ------------------------------------------------------------
    Preset(
        id="claude-code", group="subscription", label="Claude (Pro / Max) via Claude Code", kind="cli",
        cli_kind="claude_code", native_tools=False, vision=False,
        model="sonnet", models=(M("sonnet", note="alias: the current Sonnet"), M("opus", note="alias: the current Opus"),
                                M("haiku", note="alias: the current Haiku"), M("fable", note="alias: Fable (heavier on plan limits)")),
        install_url="https://code.claude.com/docs/en/setup", install_cmd="irm https://claude.ai/install.ps1 | iex",
        login_cmd="claude", price_note="Uses your Claude subscription's limits; no per-token cost in the app.",
        steps_en=("Install Claude Code: in PowerShell run `irm https://claude.ai/install.ps1 | iex` (or `winget install Anthropic.ClaudeCode`).",
                  "Open a terminal and run `claude` once, then sign in with your Claude Pro/Max account (choose the subscription login, not the API key).",
                  "Come back here and press Test connection."),
        steps_bn=("Claude Code install করুন: PowerShell-এ `irm https://claude.ai/install.ps1 | iex` চালান (বা `winget install Anthropic.ClaudeCode`)।",
                  "Terminal খুলে একবার `claude` চালান, তারপর আপনার Claude Pro/Max account দিয়ে login করুন (subscription login বাছুন, API key নয়)।",
                  "এখানে ফিরে এসে Test connection চাপুন।")),
    Preset(
        id="codex", group="subscription", label="ChatGPT (Plus / Pro) via OpenAI Codex CLI", kind="cli",
        cli_kind="codex", native_tools=False, vision=False, model="",
        install_url="https://github.com/openai/codex", install_cmd="npm install -g @openai/codex",
        login_cmd="codex login", price_note="Uses your ChatGPT plan's Codex limits; no per-token cost in the app.",
        extra={"model_hint": "empty = the model Codex picks for your plan"},
        steps_en=("Install the Codex CLI: `npm install -g @openai/codex`, or the official Windows installer on github.com/openai/codex.",
                  "Run `codex login` once in a terminal and choose Sign in with ChatGPT.",
                  "Leave the model empty to use the one your plan gives, then press Test connection."),
        steps_bn=("Codex CLI install করুন: `npm install -g @openai/codex`, বা github.com/openai/codex-এর অফিসিয়াল Windows installer।",
                  "Terminal-এ একবার `codex login` চালান, Sign in with ChatGPT বাছুন।",
                  "Model খালি রাখলে আপনার plan-এর model চলবে; তারপর Test connection চাপুন।")),
    Preset(
        id="gemini-cli", group="subscription", label="Google Gemini via Gemini CLI (free with Google login)", kind="cli",
        cli_kind="gemini", native_tools=False, vision=False, model="",
        models=(M("auto", note="default: Pro or the preview model"), M("pro"), M("flash"), M("flash-lite")),
        install_url="https://geminicli.com/docs/get-started/installation", install_cmd="npm install -g @google/gemini-cli",
        login_cmd="gemini", price_note="Free tier with a Google account (daily limits apply); no per-token cost in the app.",
        steps_en=("Install the Gemini CLI (npm install -g @google/gemini-cli).",
                  "Run `gemini` once in a terminal and choose Sign in with Google.",
                  "Press Test connection.",
                  "The same Google account also works with the Antigravity CLI preset (Google's successor to Gemini CLI for personal accounts); you can add either or both."),
        steps_bn=("Gemini CLI install করুন (npm install -g @google/gemini-cli)।",
                  "Terminal-এ একবার `gemini` চালান, Sign in with Google বাছুন।",
                  "Test connection চাপুন।",
                  "একই Google account দিয়ে Antigravity CLI preset-ও চলে (personal account-এর জন্য Gemini CLI-র পরের Google CLI); যেকোনো একটা বা দুটোই যোগ করতে পারেন।")),
    Preset(
        id="antigravity-cli", group="subscription", label="Antigravity CLI (Google sign-in)", kind="cli",
        cli_kind="antigravity", native_tools=False, vision=False, model="",
        models=(M("gemini-3.8-flash-medium", note="fast; run `agy models` for the list your account has"),
                M("gemini-4-neon-medium", note="run `agy models` for the list your account has"),
                M("gemini-4-carbon-medium", note="run `agy models` for the list your account has")),
        install_url="https://antigravity.google/docs/getting-started?tab=cli",
        install_cmd="irm https://antigravity.google/cli/install.ps1 | iex", login_cmd="agy login",
        price_note="Uses your Google account's Antigravity quota (free, Google AI Pro or Ultra); no per-token cost in the app.",
        extra={"model_hint": "empty = the CLI's default model",
               "badge": "Read Google's terms",
               "warning_en": ("Google's Antigravity terms (section 6) allow the CLI in headless mode, which is how the app "
                              "calls it (the unmodified CLI, one prompt per question, every tool denied, your login never "
                              "read). The same section forbids using Antigravity as a raw model proxy for another agent "
                              "loop, and Google decides what counts: a violation can suspend your Antigravity access (not "
                              "your Google account). Google also keeps what you send and may use it to improve its "
                              "products, and reviewers may read it unless you change that in its settings: chart data, "
                              "account figures and journal notes you ask about go to Google."),
               "warning_bn": ("Google-এর Antigravity terms (section 6) headless mode-এ CLI চালাতে দেয়, app ঠিক সেভাবেই "
                              "চালায় (CLI যেমন আছে তেমন, প্রতি প্রশ্নে একটা prompt, সব tool বন্ধ, আপনার login কখনো পড়া হয় "
                              "না)। একই section-এ অন্য agent loop-এর raw model proxy হিসেবে Antigravity ব্যবহার নিষেধ, আর "
                              "কোনটা সেটা তা Google ঠিক করে: নিয়ম ভাঙলে আপনার Antigravity access বন্ধ হতে পারে (Google "
                              "account নয়)। আপনি যা পাঠান Google তা রাখে, product উন্নত করতে ব্যবহার করতে পারে, আর settings-এ "
                              "বদল না করলে reviewer পড়তে পারে: যে chart data, account-এর সংখ্যা আর journal note নিয়ে প্রশ্ন "
                              "করবেন তা Google-এ যায়।"),
               "hints": {"not_logged_in": ("Check with `agy login --status`; sign in with `agy login` (or run `agy` once).",
                                           "`agy login --status` দিয়ে দেখুন; `agy login` দিয়ে (বা একবার `agy` চালিয়ে) sign in করুন।"),
                         "unknown": ("If it says WAITING, open `agy` once in a terminal and answer its first-run questions.",
                                     "WAITING লিখলে terminal-এ একবার `agy` খুলে প্রথমবারের প্রশ্নগুলোর উত্তর দিন।")}},
        steps_en=("Install the Antigravity CLI: in PowerShell run `irm https://antigravity.google/cli/install.ps1 | iex` (it goes to %LOCALAPPDATA%\\agy\\bin).",
                  "Open a new terminal, run `agy login` (or `agy` once) and sign in with your Google account yourself. `agy login --status` shows whether you are signed in.",
                  "Leave the model empty for the CLI's default, or pick one from `agy models`, then press Test connection.",
                  "The same Google account also works with the Gemini CLI preset; you can add either or both."),
        steps_bn=("Antigravity CLI install করুন: PowerShell-এ `irm https://antigravity.google/cli/install.ps1 | iex` চালান (এটা %LOCALAPPDATA%\\agy\\bin-এ যায়)।",
                  "নতুন terminal খুলে `agy login` (বা একবার `agy`) চালান, নিজে আপনার Google account দিয়ে sign in করুন। `agy login --status` দেখায় sign in আছে কিনা।",
                  "Model খালি রাখলে CLI-র default model চলবে, বা `agy models` থেকে একটা বাছুন; তারপর Test connection চাপুন।",
                  "একই Google account দিয়ে Gemini CLI preset-ও চলে; যেকোনো একটা বা দুটোই যোগ করতে পারেন।")),
    Preset(
        id="copilot-cli", group="subscription", label="GitHub Copilot via Copilot CLI", kind="cli",
        cli_kind="copilot", native_tools=False, vision=False, model="",
        install_url="https://github.com/github/copilot-cli", install_cmd="winget install GitHub.Copilot",
        login_cmd="copilot", price_note="Uses your Copilot plan's premium requests; no per-token cost in the app.",
        extra={"model_hint": "empty = Copilot's default model"},
        steps_en=("Install the Copilot CLI: `winget install GitHub.Copilot` (or `npm install -g @github/copilot`). It needs an active Copilot plan.",
                  "Run `copilot` once in a terminal and sign in with /login.",
                  "Press Test connection."),
        steps_bn=("Copilot CLI install করুন: `winget install GitHub.Copilot` (বা `npm install -g @github/copilot`)। Active Copilot plan লাগবে।",
                  "Terminal-এ একবার `copilot` চালান, /login দিয়ে sign in করুন।",
                  "Test connection চাপুন।")),
    # ----- APIs ----------------------------------------------------------------------------------------------
    Preset(
        id="anthropic", group="api", label="Anthropic API (Claude)", kind="anthropic",
        base_url="https://api.anthropic.com", needs_key=True, key_url="https://platform.claude.com",
        model="claude-sonnet-5-6",
        models=(M("claude-sonnet-5-6", 2.0, 10.0), M("claude-opus-5-6", 4.0, 20.0),
                M("claude-haiku-5-5", 0.10, 0.50, "prompts up to 100K tokens; $0.50 / $2.50 above"),
                M("claude-fable-5-2", 8.0, 40.0)),
        steps_en=("Create an API key in the Claude Console (Settings > API keys).", "Paste it below; it is saved in Windows Credential Manager.", "Press Test connection."),
        steps_bn=("Claude Console-এ API key বানান (Settings > API keys)।", "নিচে paste করুন; এটা Windows Credential Manager-এ save হয়।", "Test connection চাপুন।")),
    Preset(
        id="openai", group="api", label="OpenAI API", kind="openai_compatible",
        base_url="https://api.openai.com/v1", needs_key=True, key_url="https://platform.openai.com/api-keys",
        model="gpt-6.2-sol",
        models=(M("gpt-6.2-sol", 2.0, 10.0), M("gpt-6.3-astra", 8.0, 40.0), M("gpt-6.1-terra", 1.0, 5.0),
                M("gpt-6-luna", 0.10, 0.50)),
        steps_en=("Create an API key on platform.openai.com (API keys).", "Paste it below.", "Press Test connection."),
        steps_bn=("platform.openai.com-এ API key বানান (API keys)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="gemini", group="api", label="Google Gemini API (AI Studio key)", kind="openai_compatible",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai", needs_key=True,
        key_url="https://aistudio.google.com/apikey", model="gemini-3.8-flash",
        models=(M("gemini-3.8-flash", 0.75, 3.75, "price through 2026-12-31, then $1.50 / $7.50; free tier exists"),
                M("gemini-4-neon", 3.0, 15.0), M("gemini-4-carbon", 4.0, 20.0),
                M("gemini-3.5-flash-lite", 0.30, 2.50, "free tier exists")),
        price_note="A free-tier key has no per-token cost but lower limits; the prices are the paid tier.",
        steps_en=("Create a key in Google AI Studio (Get API key).", "Paste it below.", "Press Test connection."),
        steps_bn=("Google AI Studio-তে key বানান (Get API key)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="openrouter", group="api", label="OpenRouter (many models, one key)", kind="openai_compatible",
        base_url="https://openrouter.ai/api/v1", needs_key=True, key_url="https://openrouter.ai/settings/keys",
        model="openrouter/auto", models=(M("openrouter/auto", note="routes to a model per request; " + CHECK),
                                         M("~openai/gpt-sol-latest", note=CHECK)),
        price_note="Prices depend on the model OpenRouter uses: enter them, or the budget cap does not count it.",
        steps_en=("Create a key on openrouter.ai (Keys).", "Paste it below.", "Press Test connection."),
        steps_bn=("openrouter.ai-তে key বানান (Keys)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="groq", group="api", label="Groq (fast open models)", kind="openai_compatible",
        base_url="https://api.groq.com/openai/v1", needs_key=True, key_url="https://console.groq.com/keys",
        model="openai/gpt-oss-120b",
        models=(M("openai/gpt-oss-120b", 0.33, 0.71), M("openai/gpt-oss-20b", 0.17, 0.36),
                M("llama-3.3-70b-versatile", note="price not listed: " + CHECK)),
        steps_en=("Create a key in the Groq console (API Keys).", "Paste it below.", "Press Test connection."),
        steps_bn=("Groq console-এ key বানান (API Keys)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="deepseek", group="api", label="DeepSeek API", kind="openai_compatible",
        base_url="https://api.deepseek.com", needs_key=True, key_url="https://platform.deepseek.com/api_keys",
        model="deepseek-flash", models=(M("deepseek-flash", note=CHECK), M("deepseek-v4-pro", note=CHECK)),
        price_note="DeepSeek's prices were not readable when checked: enter them.",
        steps_en=("Create a key on platform.deepseek.com (API keys).", "Paste it below.", "Press Test connection."),
        steps_bn=("platform.deepseek.com-এ key বানান (API keys)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="mistral", group="api", label="Mistral API", kind="openai_compatible",
        base_url="https://api.mistral.ai/v1", needs_key=True, key_url="https://console.mistral.ai/api-keys",
        model="mistral-large-latest", models=(M("mistral-large-latest", note=CHECK), M("mistral-small-latest", note=CHECK)),
        price_note="The -latest names point to Mistral's current models; enter that model's price.",
        steps_en=("Create a key in the Mistral console (API keys).", "Paste it below.", "Press Test connection."),
        steps_bn=("Mistral console-এ key বানান (API keys)।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="xai", group="api", label="xAI Grok API", kind="openai_compatible",
        base_url="https://api.grok.com/v1", needs_key=True, key_url="https://console.x.ai",
        model="grok-4.7", models=(M("grok-4.7", 2.0, 6.0),),
        steps_en=("Create a key in the xAI console.", "Paste it below.", "Press Test connection."),
        steps_bn=("xAI console-এ key বানান।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="azure-openai", group="api", label="Azure OpenAI (your resource)", kind="openai_compatible",
        url_mode="azure", needs_key=True, key_url="https://portal.azure.com",
        model="", price_note="Your Azure deployment's price: enter it from the Azure pricing page.",
        extra={"api_version": AZURE_API_VERSION},
        steps_en=("In the Azure portal open your Azure OpenAI resource: copy its endpoint (https://NAME.openai.azure.com) and Key 1.",
                  "Enter the endpoint, your deployment name and the API version (2024-10-21 is the GA version).",
                  "Paste the key below and press Test connection."),
        steps_bn=("Azure portal-এ আপনার Azure OpenAI resource খুলুন: endpoint (https://NAME.openai.azure.com) আর Key 1 copy করুন।",
                  "Endpoint, deployment name আর API version দিন (GA version 2024-10-21)।",
                  "নিচে key paste করে Test connection চাপুন।")),
    Preset(
        id="together", group="api", label="Together AI", kind="openai_compatible",
        base_url="https://api.together.ai/v1", needs_key=True, key_url="https://www.together.ai",
        model="MiniMaxAI/MiniMax-M3.1-Flash", models=(M("MiniMaxAI/MiniMax-M3.1-Flash", note=CHECK),),
        price_note="Enter the model's price from Together's pricing page.",
        steps_en=("Create a key on together.ai.", "Paste it below.", "Press Test connection."),
        steps_bn=("together.ai-তে key বানান।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="fireworks", group="api", label="Fireworks AI", kind="openai_compatible",
        base_url="https://api.fireworks.ai/inference/v1", needs_key=True, key_url="https://fireworks.ai",
        model="accounts/fireworks/models/llama-v3p1-8b-instruct",
        models=(M("accounts/fireworks/models/llama-v3p1-8b-instruct", note="the docs' example model; " + CHECK),),
        price_note="Enter the model's price from Fireworks' pricing page.",
        steps_en=("Create a key on fireworks.ai.", "Paste it below.", "Press Test connection."),
        steps_bn=("fireworks.ai-তে key বানান।", "নিচে paste করুন।", "Test connection চাপুন।")),
    Preset(
        id="custom", group="api", label="Other OpenAI-compatible endpoint or your own proxy", kind="openai_compatible",
        url_mode="custom", base_url="http://127.0.0.1:8080/v1", needs_key=True, model="",
        price_note="Enter the prices if the endpoint charges, or the budget cap does not count it.",
        extra={"key_optional": True},
        steps_en=("Enter the base URL that ends before /chat/completions (for example https://host/v1).",
                  "Enter the model name and, if the endpoint needs one, its key.", "Press Test connection."),
        steps_bn=("/chat/completions-এর আগের base URL দিন (যেমন https://host/v1)।",
                  "Model-এর নাম দিন, endpoint key চাইলে key দিন।", "Test connection চাপুন।")),
    # ----- local servers ---------------------------------------------------------------------------------------
    Preset(
        id="ollama", group="local", label="Ollama", kind="openai_compatible", url_mode="local",
        base_url="http://127.0.0.1:11434/v1", model="qwen3:8b", models=(M("qwen3:8b"), M("gpt-oss:20b")), vision=False,
        install_url="https://ollama.com/download", price_note="Free, runs on this PC.",
        steps_en=("Install Ollama from ollama.com/download.", "In a terminal run `ollama pull qwen3:8b` (or another model).",
                  "Press Test connection. If a small model answers with broken tool calls, untick native tools."),
        steps_bn=("ollama.com/download থেকে Ollama install করুন।", "Terminal-এ `ollama pull qwen3:8b` (বা অন্য model) চালান।",
                  "Test connection চাপুন। ছোট model-এর tool call ভাঙলে native tools বন্ধ করুন।")),
    Preset(
        id="lmstudio", group="local", label="LM Studio", kind="openai_compatible", url_mode="local",
        base_url="http://127.0.0.1:1234/v1", model="", vision=False, install_url="https://lmstudio.ai",
        price_note="Free, runs on this PC.",
        steps_en=("Install LM Studio and download a model.", "Open the Developer tab and start the server (port 1234).",
                  "Enter the model name shown there and press Test connection."),
        steps_bn=("LM Studio install করে একটা model download করুন।", "Developer tab-এ server চালু করুন (port 1234)।",
                  "সেখানে দেখানো model-এর নাম দিয়ে Test connection চাপুন।")),
    Preset(
        id="llamacpp", group="local", label="llama.cpp server", kind="openai_compatible", url_mode="local",
        base_url="http://127.0.0.1:9931/v1", model="", vision=False,
        install_url="https://github.com/ggml-org/llama.cpp", price_note="Free, runs on this PC.",
        steps_en=("Start `llama-server -m your-model.gguf` (its default port is 9931; tool calling needs Jinja, on by default).",
                  "Change the port here if you started it with --port.", "Press Test connection."),
        steps_bn=("`llama-server -m your-model.gguf` চালান (default port 9931; tool calling-এর জন্য Jinja লাগে, default-এ চালু)।",
                  "--port দিয়ে চালালে এখানে port বদলান।", "Test connection চাপুন।")),
    # ----- free-tier router on this PC -------------------------------------------------------------------------
    Preset(
        id="freellmapi", group="router", label="FreeLLMAPI (free-tier router on this PC)", kind="openai_compatible",
        url_mode="local", base_url="http://127.0.0.1:31415/v1", needs_key=True, vision=False, native_tools=True,
        model="auto", models=(M("auto", note="the router picks a free model for each request"),
                              M("auto:fast", note="favours measured speed"), M("auto:smart", note="favours the strongest models")),
        install_url="https://apps.microsoft.com/detail/9PBN6G8K2B7F",
        price_note="Free: the free tiers of the providers you add in FreeLLMAPI; no per-token cost in the app.",
        extra={"free": True, "key_prefix": "freellmapi-", "alt_base_urls": ["http://127.0.0.1:3001/v1"],
               "docs_url": "https://github.com/tashfeenahmed/freellmapi", "not_for_routes": ["deep", "brief"],
               "badge": "Sends prompts to third parties",
               "warning_en": ("FreeLLMAPI runs on this PC but forwards every prompt to the third-party free providers you "
                              "add in it (Groq, Google, Cerebras and others), so whatever the AI sends (chart data, account "
                              "figures, journal notes) passes through those companies under their terms. Its README says it "
                              "is for personal experimentation only, and free tiers can change or stop at any time. Tool "
                              "calling quality depends on the model the router picks, so it is not recommended for deep "
                              "analysis or the morning brief: pick another provider for those in Model routing."),
               "warning_bn": ("FreeLLMAPI এই PC-তে চলে, কিন্তু প্রতিটা prompt আপনি যে third-party free provider যোগ করবেন "
                              "(Groq, Google, Cerebras ইত্যাদি) তাদের কাছে পাঠায়; তাই AI যা পাঠায় (chart data, account-এর "
                              "সংখ্যা, journal note) সব ওই কোম্পানিগুলোর মধ্য দিয়ে তাদের terms মেনে যায়। এর README বলে এটা "
                              "শুধু personal experimentation-এর জন্য, আর free tier যেকোনো সময় বদলাতে বা বন্ধ হতে পারে। Tool "
                              "call-এর মান router কোন model বাছে তার উপর নির্ভর করে, তাই deep analysis বা morning brief-এর "
                              "জন্য এটা recommended নয়: Model routing-এ ওগুলোর জন্য অন্য provider বাছুন।"),
               "hints": {"server_down": ("Open the FreeLLMAPI app (tray icon; it listens on port 31415) or start its Docker "
                                         "container (port 3001), and check that the port here matches.",
                                         "FreeLLMAPI app খুলুন (tray icon; এটা port 31415-এ চলে) বা Docker container চালু "
                                         "করুন (port 3001), আর এখানের port মিলছে কিনা দেখুন।"),
                         "bad_key": ("Copy the unified key (it starts with freellmapi-) from the tray popover (Copy Key) or "
                                     "the dashboard's Keys page and save it again.",
                                     "Tray popover (Copy Key) বা dashboard-এর Keys page থেকে unified key (freellmapi- দিয়ে শুরু) "
                                     "copy করে আবার save করুন।"),
                         "rate_limit": ("Every free provider in FreeLLMAPI is at its limit right now; add more provider keys "
                                        "there or wait for the limits to reset.",
                                        "FreeLLMAPI-র সব free provider এখন limit-এ; সেখানে আরও provider key যোগ করুন বা limit "
                                        "reset হওয়া পর্যন্ত অপেক্ষা করুন।")}},
        steps_en=("Install the FreeLLMAPI desktop app from the Microsoft Store (search FreeLLMAPI; it is signed and updates "
                  "itself). It runs from the tray on http://127.0.0.1:31415. Docker instead: see its GitHub page (port 3001).",
                  "Open its dashboard (tray icon > Open Dashboard) and add your own free provider keys on the Keys page.",
                  "Copy the unified key (it starts with freellmapi-) from the tray popover or the Keys page header.",
                  "Paste it in this card (it is saved in Windows Credential Manager), keep port 31415 (3001 for Docker) and press Test."),
        steps_bn=("Microsoft Store থেকে FreeLLMAPI desktop app install করুন (FreeLLMAPI লিখে খুঁজুন; এটা signed আর নিজে update "
                  "হয়)। এটা tray থেকে http://127.0.0.1:31415-এ চলে। Docker চাইলে: এর GitHub page দেখুন (port 3001)।",
                  "এর dashboard খুলুন (tray icon > Open Dashboard), Keys page-এ নিজের free provider key যোগ করুন।",
                  "Tray popover বা Keys page-এর উপর থেকে unified key (freellmapi- দিয়ে শুরু) copy করুন।",
                  "এই card-এ paste করুন (Windows Credential Manager-এ save হয়), port 31415 রাখুন (Docker হলে 3001), তারপর Test চাপুন।")),
)

BY_ID = {p.id: p for p in PRESETS}


def get(preset_id: str) -> Preset:
    p = BY_ID.get(preset_id)
    if p is None:
        raise KeyError(f"no preset {preset_id}")
    return p


def preset_of(cfg: AIProviderConfig) -> Optional[Preset]:
    """The preset an entry was made from (or, for older entries, one that matches its kind and URL)."""
    if cfg.preset in BY_ID:
        return BY_ID[cfg.preset]
    if cfg.kind == "cli":
        return next((p for p in PRESETS if p.cli_kind and p.cli_kind == cfg.cli_kind), None) or (
            BY_ID["claude-code"] if (cfg.command or "").split()[:1] == ["claude"] else None)
    url = (cfg.base_url or "").rstrip("/")
    return next((p for p in PRESETS if p.url_mode in ("fixed", "local") and p.base_url and p.base_url.rstrip("/") == url
                 and p.kind == cfg.kind), None)


# ----- URLs ------------------------------------------------------------------------------------------------
def is_loopback_host(host: str) -> bool:
    host = (host or "").strip("[]").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_base_url(p: Preset, url: str, azure_deployment: str = "", api_version: str = "") -> str:
    """The base URL an entry may use, or ValueError. fixed: the preset's own; local: http(s) on this PC only;
    custom: https anywhere or http on this PC; azure: https on an Azure OpenAI host."""
    url = (url or "").strip()
    if p.url_mode == "fixed":
        if url and url.rstrip("/") != p.base_url.rstrip("/"):
            raise ValueError(f"{p.label} always uses {p.base_url}")
        return p.base_url
    if not url:
        url = p.base_url
    if len(url) > 300 or any(c in url for c in " \t\r\n\"'<>\\"):
        raise ValueError("bad URL")
    u = urlparse(url)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password or u.query or u.fragment:
        raise ValueError("the URL must be http(s)://host[:port]/path, with no user, query or #")
    if p.url_mode == "local":
        if not is_loopback_host(u.hostname):
            raise ValueError("a local server must be on this PC (127.0.0.1 or localhost)")
        return url.rstrip("/")
    if p.url_mode == "custom":
        if u.scheme == "http" and not is_loopback_host(u.hostname):
            raise ValueError("use https for an endpoint that is not on this PC (the key would travel in clear text)")
        return url.rstrip("/")
    # azure
    if u.scheme != "https" or not AZURE_HOST.match(u.hostname.lower()) or u.port not in (None, 443):
        raise ValueError("the Azure endpoint must look like https://NAME.openai.azure.com")
    if not re.match(r"^[\w.-]{1,64}$", azure_deployment or ""):
        raise ValueError("enter the Azure deployment name (letters, digits, - _ .)")
    if not API_VERSION_RE.match(api_version or ""):
        raise ValueError("enter the Azure API version, for example 2024-10-21")
    return f"https://{u.hostname.lower()}"


def new_provider_id(preset_id: str, taken: set[str]) -> str:
    base = re.sub(r"[^\w.-]", "-", preset_id)[:56] or "ai"
    if base not in taken:
        return base
    i = 2
    while f"{base}-{i}" in taken:
        i += 1
    return f"{base}-{i}"


def build_config(p: Preset, pid: str, label: str = "", model: Optional[str] = None, base_url: str = "",
                 price_in: Optional[float] = None, price_out: Optional[float] = None,
                 azure_deployment: str = "", api_version: str = "", native_tools: Optional[bool] = None,
                 timeout_s: Optional[int] = None) -> AIProviderConfig:
    """A settings entry from a preset. The key reference is fixed (ai:<id>), so no entry can point at another
    stored secret; a CLI's command is built by the app, never typed."""
    if not PID_RE.match(pid or ""):
        raise ValueError("bad provider id")
    model = (p.model if model is None else model).strip()
    if model and not MODEL_RE.match(model):
        raise ValueError("bad model name")
    if p.kind != "cli" and not model and p.url_mode != "azure":
        raise ValueError("enter a model name")
    url = "" if p.kind == "cli" else check_base_url(p, base_url, azure_deployment, api_version or p.extra.get("api_version", ""))
    choice = next((m for m in p.models if m.id == model), None)
    pin = choice.price_in if (price_in is None and choice) else (price_in or 0.0)
    pout = choice.price_out if (price_out is None and choice) else (price_out or 0.0)
    for v in (pin, pout):
        if not (0 <= float(v) <= 1000):
            raise ValueError("prices must be 0-1000 USD per 1M tokens")
    cfg: dict[str, Any] = dict(id=pid, kind=p.kind, label=(label or p.label).strip()[:80], base_url=url, model=model,
                               key_ref=f"ai:{pid}" if p.needs_key else "", vision=p.vision,
                               native_tools=p.native_tools if native_tools is None or p.kind == "cli" else bool(native_tools),
                               price_in_per_mtok=float(pin), price_out_per_mtok=float(pout), preset=p.id)
    if p.kind == "cli":
        from .cli_support import display_command
        cfg.update(cli_kind=p.cli_kind, command=display_command(p.cli_kind, model), vision=False, native_tools=False,
                   price_in_per_mtok=0.0, price_out_per_mtok=0.0)
    if p.url_mode == "azure":
        cfg.update(azure_deployment=azure_deployment, api_version=api_version or AZURE_API_VERSION,
                   model=model or azure_deployment)
    if timeout_s is not None:
        cfg["timeout_s"] = int(timeout_s)
    elif p.group == "local" or p.kind == "cli":
        cfg["timeout_s"] = 300
    else:
        cfg["timeout_s"] = 120
    return AIProviderConfig(**cfg)


# ----- errors: one code and one clear sentence (English + Bangla) --------------------------------------------
CODES = ("not_installed", "not_logged_in", "bad_key", "no_key", "model_not_found", "server_down", "rate_limit",
         "timeout", "budget", "bad_reply", "unknown")

_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("not_installed", re.compile(r"command not found|not found on this pc|no such file or directory|"
                                 r"is not recognized as (?:an internal or external command|the name of a cmdlet)", re.I)),
    ("not_logged_in", re.compile(r"not logged in|please run /login|/login|run `?codex login|codex login|log ?in again|"
                                 r"please set an auth method|sign in|login required|authentication required|authentication_failed|"
                                 r"oauth|credentials? (?:not found|missing|expired)|session expired|token expired", re.I)),
    ("rate_limit", re.compile(r"\b429\b|rate.?limit|too many requests|quota|usage limit|limit reached|resource.?exhausted|"
                              r"exceeded your|overloaded|\b529\b", re.I)),
    ("model_not_found", re.compile(r"model[_ ]not[_ ]found|unknown model|invalid model|model .{0,60}(does not exist|not found|"
                                   r"is not supported|unavailable|is not recognized as a known model)|no such model|deploymentnotfound|"
                                   r"the model `?[^`\s]+`? does not exist", re.I)),
    ("bad_key", re.compile(r"\b401\b|\b403\b|invalid.{0,10}api.?key|incorrect api key|invalid x-api-key|unauthori[sz]ed|"
                           r"permission denied|forbidden|api key not valid|authentication", re.I)),
    ("server_down", re.compile(r"cannot reach|connection refused|connecterror|connect error|failed to establish|"
                               r"name or service not known|getaddrinfo|\b50[234]\b|service unavailable", re.I)),
    ("timeout", re.compile(r"timed? ?out|did not answer in", re.I)),
)


def classify_error(text: str, status: Optional[int] = None, cli: bool = False) -> str:
    """A code for an error message. HTTP status first, then the message text."""
    t = text or ""
    if status == 429:
        return "rate_limit"
    if status == 404 and re.search(r"model|deployment", t, re.I):
        return "model_not_found"
    if status in (401, 403):
        return "not_logged_in" if cli else "bad_key"
    if status in (502, 503, 504):
        return "server_down"
    for code, rx in _PATTERNS:
        if rx.search(t):
            if code == "bad_key" and cli:
                return "not_logged_in"  # a CLI has no key: a 401 there means its login ran out
            return code
    if status == 404:
        return "server_down"  # a wrong base URL answers 404 for /chat/completions
    return "unknown"


def explain(code: str, p: Optional[Preset], label: str = "", detail: str = "") -> dict[str, str]:
    """What to do about an error, in English and Bangla."""
    name = label or (p.label if p else "this provider")
    login = (p.login_cmd if p else "") or "the CLI"
    install = (p.install_cmd if p else "") or "the official installer"
    url = (p.base_url if p else "") or "the server"
    msgs = {
        "not_installed": (f"{name}: the CLI is not installed or not on PATH. Install it with `{install}` (official page in the setup steps), then restart the app.",
                          f"{name}: CLI install করা নেই বা PATH-এ নেই। `{install}` দিয়ে install করুন (setup steps-এ অফিসিয়াল page), তারপর app restart করুন।"),
        "not_logged_in": (f"{name}: not logged in. Open a terminal, run `{login}` once and sign in yourself, then test again.",
                          f"{name}: login করা নেই। Terminal খুলে নিজে একবার `{login}` চালিয়ে sign in করুন, তারপর আবার test করুন।"),
        "bad_key": (f"{name}: the API key was refused. Check that you pasted the whole key and that it is active, then save it again.",
                    f"{name}: API key গ্রহণ হয়নি। পুরো key paste করেছেন কিনা আর key active কিনা দেখে আবার save করুন।"),
        "no_key": (f"{name}: no API key is saved yet. Paste your key and save it.",
                   f"{name}: এখনো কোনো API key save করা নেই। Key paste করে save করুন।"),
        "model_not_found": (f"{name}: the model name is not available for this account. Pick another model or check its exact name.",
                            f"{name}: এই model এই account-এ পাওয়া যাচ্ছে না। অন্য model বাছুন বা সঠিক নাম দেখুন।"),
        "server_down": (f"{name}: cannot reach {url}. If it is a local server, start it; otherwise check the internet and the URL.",
                        f"{name}: {url}-এ পৌঁছানো যাচ্ছে না। Local server হলে চালু করুন; না হলে internet আর URL দেখুন।"),
        "rate_limit": (f"{name}: rate limit or plan limit reached. Wait a little, or use another provider in the fallback chain.",
                       f"{name}: rate limit বা plan-এর limit শেষ। একটু অপেক্ষা করুন, বা fallback chain-এর অন্য provider ব্যবহার করুন।"),
        "timeout": (f"{name}: no answer in time. A local model may still be loading; try again.",
                    f"{name}: সময়মতো উত্তর আসেনি। Local model হয়তো এখনো load হচ্ছে; আবার চেষ্টা করুন।"),
        "budget": (f"{name}: the AI budget cap is used up, so the test was not sent.",
                   f"{name}: AI budget-এর সীমা শেষ, তাই test পাঠানো হয়নি।"),
        "bad_reply": (f"{name}: answered, but not in a form the app can read.",
                      f"{name}: উত্তর এসেছে, কিন্তু app পড়তে পারে এমন আকারে নয়।"),
        "unknown": (f"{name}: the test failed.", f"{name}: test ব্যর্থ হয়েছে।"),
    }
    en, bn = msgs.get(code, msgs["unknown"])
    hint = ((p.extra.get("hints") or {}) if p else {}).get(code)
    if hint:
        en, bn = f"{en} {hint[0]}", f"{bn} {hint[1]}"
    d = (detail or "").strip()
    return {"code": code if code in msgs else "unknown", "en": en, "bn": bn, "detail": d[:300]}


# ----- detection -------------------------------------------------------------------------------------------
def models_url(base_url: str) -> str:
    return (base_url or "").rstrip("/") + "/models"


async def probe_local(url: str, timeout: float = 1.0) -> bool:
    """A local server answers GET {base}/models. Only loopback hosts are ever probed."""
    u = urlparse(url or "")
    if u.scheme not in ("http", "https") or not is_loopback_host(u.hostname or ""):
        return False
    import httpx

    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as c:
            r = await c.get(models_url(url))
        return r.status_code < 500
    except Exception:  # noqa: BLE001 - not running
        return False


async def probe_router(url: str, key: Optional[str] = None, timeout: float = 1.0) -> Optional[int]:
    """GET {base}/models on a router on this PC, with its key when one is saved: the HTTP status (401 = running,
    the key is missing or refused), or None when nothing answers. The key is only ever sent to a loopback host,
    never through a proxy, and no redirect is followed."""
    u = urlparse(url or "")
    if u.scheme not in ("http", "https") or not is_loopback_host(u.hostname or ""):
        return None
    import httpx

    headers = {"Authorization": f"Bearer {key}"} if key else {}
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False) as c:
            r = await c.get(models_url(url), headers=headers)
        return r.status_code
    except Exception:  # noqa: BLE001 - not running
        return None


def find_cli(cli_kind: str) -> Optional[str]:
    """The CLI's path, without running it (PATH and the common install folders)."""
    import os
    import sys

    from . import cli_support as cs

    name = cs.EXE.get(cli_kind)
    if not name:
        return None
    return cs.resolve_executable(name, os.environ, sys.platform == "win32", os.path.isfile)


async def detect(providers: list[AIProviderConfig], has_secret: Any, find: Any = None, probe: Any = None,
                 get_secret: Any = None, probe_key: Any = None) -> list[dict[str, Any]]:
    """Every preset with what was found on this PC: the CLI on PATH (never run), the local server answering on its
    port, the router answering on one of its ports (with the saved key accepted yes/no), and the entries already made
    from it (with key saved yes/no)."""
    import asyncio

    find = find or find_cli
    probe = probe or probe_local
    probe_key = probe_key or probe_router
    entries: dict[str, list[AIProviderConfig]] = {}
    for c in providers:
        p = preset_of(c)
        if p is not None:
            entries.setdefault(p.id, []).append(c)
    local_urls: dict[str, str] = {}
    for p in PRESETS:
        if p.group == "local":
            local_urls[p.id] = p.base_url
            for c in entries.get(p.id, []):
                local_urls[f"{p.id}::{c.id}"] = c.base_url
    keys = list(local_urls)
    # routers: the default addresses without a key (a 401 still means running), each entry's address with its key
    router_jobs: list[tuple[str, str, str, Optional[str]]] = []  # (preset id, entry id or "", url, key)
    for p in PRESETS:
        if p.group != "router":
            continue
        seen: set[str] = set()
        for c in entries.get(p.id, []):
            key = None
            if c.key_ref and has_secret(c.key_ref) and get_secret is not None:
                try:
                    key = get_secret(c.key_ref)
                except Exception:  # noqa: BLE001 - an unreadable credential store: probe without the key
                    key = None
            router_jobs.append((p.id, c.id, c.base_url, key))
            seen.add(c.base_url.rstrip("/"))
        for url in [p.base_url] + list(p.extra.get("alt_base_urls") or []):
            if url.rstrip("/") not in seen:
                router_jobs.append((p.id, "", url, None))
    results, rstat = await asyncio.gather(asyncio.gather(*(probe(local_urls[k]) for k in keys)),
                                          asyncio.gather(*(probe_key(j[2], j[3]) for j in router_jobs)))
    up = dict(zip(keys, results))
    out = []
    for p in PRESETS:
        d = p.public()
        det: dict[str, Any] = {}
        if p.kind == "cli":
            path = find(p.cli_kind)
            det["installed"] = bool(path)
            det["path"] = path or ""
        if p.group == "local":
            det["running"] = bool(up.get(p.id)) or any(up.get(f"{p.id}::{c.id}") for c in entries.get(p.id, []))
        if p.group == "router":
            mine = [(j, st) for j, st in zip(router_jobs, rstat) if j[0] == p.id]
            live = [(j, st) for j, st in mine if st is not None and st < 500]
            det["running"] = bool(live)
            det["url"] = live[0][0][2] if live else ""
            checked = [st for j, st in live if j[3]]
            det["key_ok"] = True if any(st == 200 for st in checked) else (
                False if any(st in (401, 403) for st in checked) else None)
        d["detected"] = det
        d["entries"] = [{"id": c.id, "label": c.label or c.id, "model": c.model,
                         "has_key": bool(has_secret(c.key_ref)) if c.key_ref else None} for c in entries.get(p.id, [])]
        out.append(d)
    return out
