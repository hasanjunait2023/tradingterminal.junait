# AI chat and settings

> সংক্ষেপে: AI শুধু প্রস্তাব দেয়, অর্ডার আপনি পাঠান। AI settings > Providers থেকে সাবস্ক্রিপশন (Claude Code, Codex, Gemini CLI ইত্যাদি), API কী বা লোকাল মডেল যোগ করে Test connection চাপুন।

The AI reads your charts, journal and risk state through read-only tools. It has no order tool: a trade idea comes as a
proposal you accept or pass on, and every accepted order goes through the risk engine.

## Providers (AI settings > Providers)
- **Subscriptions** (no per-token cost; you log in once in a terminal): Claude Code, the OpenAI Codex CLI (ChatGPT),
  the Gemini CLI, the Copilot CLI and Google's Antigravity CLI. They run with no tools, in an empty folder.
- **API keys**: Anthropic, OpenAI, Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Azure OpenAI, Together, Fireworks or
  any OpenAI-compatible endpoint. The key goes to Windows Credential Manager and is never shown again.
- **Local**: Ollama, LM Studio, llama.cpp server. **Free router**: FreeLLMAPI (its card explains what leaves the PC).
- **Test connection** sends one tiny prompt and says what to do if it fails. **Fallback order**: when one provider
  fails the next answers, and the reply says which.
- Adding, keys, tests and the order are PC-only.

## The other tabs
- **Knowledge**: your rules, strategies and notes, searched by keyword (and by meaning with an Ollama embedding model).
- **Skills**: step-by-step playbooks (market analysis, risk check, trade review, morning brief and more); every version
  is kept.
- **Memory**: kept only when you said it yourself; never anything that looks like a password, key or account number.
- **Analyses**: each recorded view is scored after its horizon (hit rate, Brier score).
- **Instructions**: your custom instructions, default and analysis provider, routing and budget, MT5 safety.
- **Evals**: test cases to compare models on your own questions.

## In the chat
- Numbers in an answer must come from a tool, your knowledge base or your message; unchecked numbers are marked.
- **Deep** runs bull, bear and risk passes and a judge (about 4x the cost; the estimate shows first).
- The morning brief can run on a schedule (AI settings, PC only) and goes to the bell and Telegram.
- Search understands English, Bangla and Banglish.
