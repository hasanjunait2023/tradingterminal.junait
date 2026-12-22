"""Bangla-friendly search: common trading words in English, Bangla script and Banglish all find each other.

Junait writes "gold", "গোল্ড", "সোনা" or "XAUUSD" for the same thing. A query is expanded with the other spellings of
each word it contains (GLOSSARY, both directions), and Bangla words lose a common suffix (গোল্ডের -> গোল্ড, রুলগুলো ->
রুল) so a prefix search finds the plain word. The knowledge base also keeps an FTS5 trigram index, which finds Bangla
text by any three-letter piece, and its word index treats Bangla vowel signs as part of a word (SQLite's default
tokenizer split Bangla words apart at every vowel sign).
"""
from __future__ import annotations

import re

# each group: spellings of one term (English, Bangla script, Banglish); every member finds the others
GROUPS: list[tuple[str, ...]] = [
    ("gold", "xauusd", "xau", "গোল্ড", "সোনা"),
    ("silver", "xagusd", "xag", "সিলভার", "রূপা"),
    ("oil", "crude", "wti", "usoil", "অয়েল", "তেল"),
    ("bitcoin", "btc", "btcusd", "বিটকয়েন"),
    ("dollar", "usd", "ডলার"), ("euro", "eur", "ইউরো"), ("pound", "gbp", "পাউন্ড"), ("yen", "jpy", "ইয়েন"),
    ("risk", "রিস্ক", "ঝুঁকি"), ("rule", "rules", "রুল", "নিয়ম"), ("stop", "sl", "স্টপ"), ("loss", "লস", "ক্ষতি"),
    ("profit", "প্রফিট", "লাভ"), ("target", "tp", "টার্গেট"), ("entry", "এন্ট্রি"), ("exit", "এক্সিট"),
    ("trend", "ট্রেন্ড"), ("support", "সাপোর্ট"), ("resistance", "রেজিস্ট্যান্স", "রেজিস্টেন্স"),
    ("breakout", "ব্রেকআউট"), ("liquidity", "লিকুইডিটি"), ("candle", "ক্যান্ডেল"), ("chart", "চার্ট"),
    ("lot", "লট"), ("spread", "স্প্রেড"), ("drawdown", "dd", "ড্রডাউন"), ("daily", "দৈনিক", "ডেইলি"),
    ("buy", "বাই", "কেনা"), ("sell", "সেল", "বেচা"), ("news", "নিউজ", "খবর"), ("session", "সেশন"),
    ("london", "লন্ডন"), ("york", "ইয়র্ক"), ("asia", "এশিয়া"), ("strategy", "স্ট্র্যাটেজি", "স্ট্রাটেজি", "কৌশল"),
    ("setup", "সেটআপ"), ("plan", "প্ল্যান", "পরিকল্পনা"), ("analysis", "অ্যানালাইসিস", "এনালাইসিস", "বিশ্লেষণ"),
    ("journal", "জার্নাল"), ("lesson", "শিক্ষা"), ("prop", "প্রপ"), ("firm", "ফার্ম"), ("account", "অ্যাকাউন্ট", "একাউন্ট"),
    ("broker", "ব্রোকার"), ("scalp", "scalping", "স্ক্যাল্প", "স্ক্যাল্পিং"), ("swing", "সুইং"), ("trade", "ট্রেড"),
    ("market", "মার্কেট", "বাজার"), ("price", "প্রাইস", "দাম"), ("level", "levels", "লেভেল"), ("killzone", "কিলজোন"),
]
_INDEX: dict[str, tuple[str, ...]] = {}
for _g in GROUPS:
    for _w in _g:
        _INDEX[_w] = tuple(dict.fromkeys(_INDEX.get(_w, ()) + _g))

# longest first; only stripped when at least two letters stay
BN_SUFFIXES = ("গুলোর", "গুলো", "গুলি", "দের", "েরা", "ের", "এর", "য়ের", "টার", "টির", "টা", "টি", "কে", "তে", "রা", "র", "ে")
_BN = re.compile(r"[\u0980-\u09FF]")


def stem_bn(word: str) -> str:
    if not _BN.search(word):
        return word
    for suf in BN_SUFFIXES:
        if word.endswith(suf) and len(word) - len(suf) >= 2:
            return word[: -len(suf)]
    return word


def expand(tokens: list[str], limit: int = 40) -> list[str]:
    """The query's words, their stems and the other spellings of each glossary term (order kept, no repeats)."""
    out: list[str] = []
    for t in tokens:
        for w in (t, stem_bn(t)):
            if w not in out:
                out.append(w)
            for alt in _INDEX.get(w, ()):
                if alt not in out:
                    out.append(alt)
    return out[:limit]


def has_bangla(text: str) -> bool:
    return bool(_BN.search(text or ""))


# Bangla combining marks (vowel signs, virama, nukta, candrabindu...): part of a word for the FTS5 tokenizer
BN_TOKENCHARS = "".join(chr(c) for c in [*range(0x981, 0x984), 0x9BC, *range(0x9BE, 0x9C5), 0x9C7, 0x9C8, 0x9CB,
                                          0x9CC, 0x9CD, 0x9D7, 0x9E2, 0x9E3])
