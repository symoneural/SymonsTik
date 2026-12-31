"""Token budgeting with openai/tiktoken.

Counts match OpenAI's tokenizer. For Claude they are only an estimate, which is
fine for deciding how much of a log to send. Real usage comes from each API reply.
"""
from functools import lru_cache


@lru_cache(maxsize=1)
def _encoding():
    try:
        import tiktoken

        return tiktoken.get_encoding("o200k_base")  # downloaded and cached on first use
    except Exception as e:  # e.g. offline build machine
        print(f"tiktoken unavailable ({e}); estimating from text length instead")
        return None


def count(text: str) -> int:
    enc = _encoding()
    return len(enc.encode(text, disallowed_special=())) if enc else len(text) // 3


def clip(text: str, limit: int) -> str:
    """Trim to about `limit` tokens, keeping both ends: the first error is often far above the last line."""
    # Cheap first cut, so a huge log is never tokenized whole.
    span = limit * 8
    if len(text) > 2 * span:
        head, tail, cut = text[:span], text[-span:], True
    else:
        head = tail = text
        cut = False
    enc = _encoding()
    n_head, n_tail = limit * 2 // 5, limit * 3 // 5
    if enc is None:
        if not cut and len(text) <= limit * 3:
            return text
        head, tail = head[: n_head * 3], tail[-n_tail * 3 :]
    else:
        h = enc.encode(head, disallowed_special=())
        if not cut and len(h) <= limit:
            return text
        t = enc.encode(tail, disallowed_special=()) if cut else h
        head, tail = enc.decode(h[:n_head]), enc.decode(t[-n_tail:])
    return f"{head}\n[... middle skipped; use read_file or search to see it ...]\n{tail}"
