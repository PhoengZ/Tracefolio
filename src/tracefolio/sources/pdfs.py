import io

from ..errors import TracefolioError


def is_pdf(path: str) -> bool:
    return path.lower().endswith(".pdf")


def is_document_artifact(path: str) -> bool:
    return path.lower().endswith((".ipynb", ".pdf"))


def _truncate_utf8(text: str, max_bytes: int) -> str:
    marker = "\n# [pdf-text-v1 truncated to byte budget]\n"
    marker_bytes = len(marker.encode("utf-8"))
    keep = max(0, max_bytes - marker_bytes)
    raw = text.encode("utf-8")[:keep]
    return raw.decode("utf-8", errors="ignore") + marker


def normalize_pdf(raw: bytes, limits, *, full_content=False) -> tuple[str, dict]:
    if not full_content and len(raw) > limits.max_notebook_bytes:
        raise TracefolioError("content_budget", exit_code=3)
    try:
        from pypdf import PdfReader
    except ImportError:
        raise TracefolioError("pdf_reader_unavailable", exit_code=3) from None
    try:
        reader = PdfReader(io.BytesIO(raw))
        if reader.is_encrypted:
            raise TracefolioError("pdf_encrypted", exit_code=3)
        pages = []
        for idx, page in enumerate(reader.pages, start=1):
            extracted = (page.extract_text() or "").replace("\x00", "").strip()
            if extracted:
                pages.append(f"# pdf-text-v1 page {idx}\n{extracted}\n")
    except TracefolioError:
        raise
    except Exception:  # noqa: BLE001 - isolate malformed PDFs
        raise TracefolioError("invalid_pdf", exit_code=3) from None

    if not pages:
        raise TracefolioError("pdf_no_extractable_text", exit_code=3)

    text = "\n".join(pages)
    if not full_content and len(text.encode("utf-8")) > limits.max_text_file_bytes:
        text = _truncate_utf8(text, limits.max_text_file_bytes)
    return text, {"normalization": "pdf-text-v1"}
