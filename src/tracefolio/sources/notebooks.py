import hashlib
import json
from dataclasses import dataclass

from ..errors import TracefolioError
from .pdfs import is_pdf, normalize_pdf


@dataclass(frozen=True)
class NotebookSource:
    text: str
    cells: list[dict]


def normalize_notebook(raw_json: str) -> NotebookSource:
    try:
        doc = json.loads(raw_json)
        if not isinstance(doc, dict) or not isinstance(doc.get("cells"), list):
            raise TypeError
        texts, cells = [], []
        for index, cell in enumerate(doc["cells"]):
            if not isinstance(cell, dict):
                raise TypeError
            kind = cell.get("cell_type")
            if kind not in {"code", "markdown"}:
                continue
            source = cell.get("source", [])
            if isinstance(source, list) and all(isinstance(s, str) for s in source):
                source = "".join(source)
            if not isinstance(source, str):
                raise TypeError
            hashed = hashlib.sha256(source.encode("utf-8")).hexdigest()
            cells.append({"cell_index": index, "cell_type": kind, "source_digest": hashed})
            texts.append(f"# notebook-source-v1 cell {index} ({kind})\n{source}\n")
        return NotebookSource("\n".join(texts), cells)
    except (ValueError, TypeError, KeyError):
        raise TracefolioError("invalid_notebook", exit_code=3) from None


def normalize_text(raw: bytes, path: str, limits, *, full_content=False) -> tuple[str, dict]:
    if is_pdf(path):
        return normalize_pdf(raw, limits, full_content=full_content)
    is_notebook = path.lower().endswith(".ipynb")
    maximum = limits.max_notebook_bytes if is_notebook else limits.max_text_file_bytes
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")) and not raw.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        try:
            raw = raw.decode("utf-16").encode("utf-8")
        except UnicodeDecodeError:
            pass
    if (not full_content and len(raw) > maximum) or b"\0" in raw:
        raise TracefolioError("content_budget_or_binary", exit_code=3)
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise TracefolioError("non_utf8_content", exit_code=3) from None
    metadata = {}
    if is_notebook:
        source = normalize_notebook(text)
        text = source.text
        metadata = {"normalization": "notebook-source-v1", "cells": source.cells}
    if not full_content and len(text.encode()) > limits.max_text_file_bytes:
        raise TracefolioError("normalized_text_budget", exit_code=3)
    return text, metadata


def filter_changed_cells(before_meta: dict, after_meta: dict) -> dict:
    if not after_meta or "cells" not in after_meta or not before_meta.get("cells"):
        return after_meta
    prior_digests = {(c["cell_type"], c["source_digest"]) for c in before_meta["cells"]}
    changed = [c for c in after_meta["cells"]
               if (c["cell_type"], c["source_digest"]) not in prior_digests]
    return {**after_meta, "cells": changed or after_meta["cells"][:1]}

