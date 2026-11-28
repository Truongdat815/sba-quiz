#!/usr/bin/env python3
"""Resumable scraper for all public subject question banks on qizhub.com.

Fetches the 133 subject `/cau-hoi` URLs from https://qizhub.com/sitemap/subjects-1.xml,
parses Next.js RSC Flight payloads (including T-chunk string references and page-1 lead
questions), and saves per-subject JSON files plus a master index and combined export.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import html as html_lib
import json
import os
import random
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

SITEMAP_SUBJECTS_URL = "https://qizhub.com/sitemap/subjects-1.xml"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

SSL_CTX = ssl.create_default_context()
PUSH_RE = re.compile(r'self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)')
HEX_REF_RE = re.compile(r"^\$([0-9a-fA-F]+)$")
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)
H1_RE = re.compile(r"<h1[^>]*>(.*?)</h1>", re.S | re.I)
TAG_RE = re.compile(r"<[^>]+>")


def fetch_text(url: str, timeout: int = 25, max_retries: int = 6, expect_html: bool = True) -> str:
    last_err: Exception | None = None
    for attempt in range(max_retries):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
                body = resp.read().decode("utf-8", errors="replace")
            if expect_html and "</html>" not in body.lower():
                raise RuntimeError(f"Truncated HTML response ({len(body)} bytes)")
            return body
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code == 404:
                raise
            wait = min(30.0, (1.8 ** attempt) + random.uniform(0.3, 1.2))
            if e.code == 429:
                retry_after = e.headers.get("Retry-After")
                if retry_after and retry_after.isdigit():
                    wait = max(wait, float(retry_after))
                else:
                    wait = max(wait, 5.0 * (attempt + 1))
            time.sleep(wait)
        except Exception as e:
            last_err = e
            wait = min(20.0, (1.6 ** attempt) + random.uniform(0.2, 0.9))
            time.sleep(wait)
    raise RuntimeError(f"Failed to fetch {url} after {max_retries} attempts: {last_err}")


def get_subject_urls() -> list[str]:
    xml_text = fetch_text(SITEMAP_SUBJECTS_URL, expect_html=False)
    root = ET.fromstring(xml_text)
    ns = {"sm": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    urls = [el.text.strip() for el in root.findall("sm:url/sm:loc", ns) if el.text]
    cau_hoi_urls = [u for u in urls if u.endswith("/cau-hoi")]
    return list(dict.fromkeys(cau_hoi_urls))


def parse_rsc_chunks(html: str) -> tuple[dict[str, str], list[tuple[str, str]]]:
    """Decode Next.js Flight `self.__next_f.push([1, ...])` stream into T-chunks and JSON lines."""
    pushes = PUSH_RE.findall(html)
    combined = "".join(json.loads('"' + p + '"') for p in pushes)
    raw = combined.encode("utf-8")
    i = 0
    n = len(raw)
    t_chunks: dict[str, str] = {}
    line_chunks: list[tuple[str, str]] = []

    while i < n:
        colon = raw.find(b":", i)
        if colon == -1:
            break
        cid = raw[i:colon].decode("ascii", errors="replace").strip()
        pos = colon + 1
        if pos < n and raw[pos : pos + 1] == b"T":
            comma = raw.find(b",", pos + 1)
            if comma == -1:
                break
            length = int(raw[pos + 1 : comma].decode("ascii"), 16)
            start = comma + 1
            text_bytes = raw[start : start + length]
            t_chunks[cid] = text_bytes.decode("utf-8", errors="replace")
            i = start + length
            if i < n and raw[i : i + 1] == b"\n":
                i += 1
        else:
            nl = raw.find(b"\n", pos)
            if nl == -1:
                nl = n
            line = raw[pos:nl].decode("utf-8", errors="replace")
            line_chunks.append((cid, line))
            i = nl + 1

    return t_chunks, line_chunks


def resolve_rsc_value(val: Any, t_chunks: dict[str, str]) -> Any:
    if isinstance(val, str):
        if val == "$undefined":
            return None
        if val.startswith("$$"):
            return val[1:]
        m = HEX_REF_RE.match(val)
        if m:
            ref_id = m.group(1)
            if ref_id in t_chunks:
                return t_chunks[ref_id]
        return val
    if isinstance(val, list):
        return [resolve_rsc_value(x, t_chunks) for x in val]
    if isinstance(val, dict):
        return {k: resolve_rsc_value(v, t_chunks) for k, v in val.items()}
    return val


def walk_find_dicts(node: Any, out: list[dict[str, Any]]) -> None:
    if isinstance(node, dict):
        out.append(node)
        for v in node.values():
            walk_find_dicts(v, out)
    elif isinstance(node, list):
        for item in node:
            walk_find_dicts(item, out)


def extract_subject_title(html: str, t_chunks: dict[str, str], slug: str) -> str:
    # Try JSON-LD ItemList name first (cleanest)
    for txt in t_chunks.values():
        if '"@type":"ItemList"' in txt and '"name":' in txt:
            try:
                ld = json.loads(txt)
                name = ld.get("name", "")
                if name:
                    name = re.sub(r"^Câu hỏi môn\s+", "", name).strip()
                    if name:
                        return name
            except Exception:
                pass
    # Fallback to <h1>
    m = H1_RE.search(html)
    if m:
        txt = html_lib.unescape(TAG_RE.sub(" ", m.group(1)))
        txt = re.sub(r"\s+", " ", txt).strip()
        if txt:
            return txt
    # Fallback to <title>
    m = TITLE_RE.search(html)
    if m:
        txt = html_lib.unescape(m.group(1)).strip()
        txt = re.sub(r"\s*\|\s*QizHub.*$", "", txt, flags=re.I).strip()
        txt = re.sub(r"^Câu hỏi\s+", "", txt, flags=re.I).strip()
        if txt:
            return txt
    return slug


def parse_page_questions(html: str) -> dict[str, Any]:
    t_chunks, line_chunks = parse_rsc_chunks(html)
    lead_questions: list[dict[str, Any]] = []
    initial_questions: list[dict[str, Any]] = []
    total: int | None = None
    total_pages: int = 1
    start_index: int | None = None
    source_key: str | None = None

    for _cid, line in line_chunks:
        if not line or line[0] not in "[{":
            continue
        if (
            '"initialQuestions"' not in line
            and '"gated"' not in line
            and '"questionText"' not in line
        ):
            continue
        try:
            parsed = json.loads(line)
        except Exception:
            continue

        dicts: list[dict[str, Any]] = []
        walk_find_dicts(parsed, dicts)

        for d in dicts:
            if "initialQuestions" in d and isinstance(d["initialQuestions"], list):
                resolved = resolve_rsc_value(d["initialQuestions"], t_chunks)
                initial_questions = [q for q in resolved if isinstance(q, dict) and "questionText" in q]
                if isinstance(d.get("total"), int):
                    total = d["total"]
                if isinstance(d.get("startIndex"), int):
                    start_index = d["startIndex"]
                pag = d.get("pagination")
                if isinstance(pag, dict) and isinstance(pag.get("totalPages"), int):
                    total_pages = max(1, pag["totalPages"])
                src = d.get("source")
                if isinstance(src, dict) and isinstance(src.get("key"), str):
                    source_key = src["key"]

            if "questions" in d and "gated" in d and isinstance(d["questions"], list):
                resolved_lead = resolve_rsc_value(d["questions"], t_chunks)
                for q in resolved_lead:
                    if isinstance(q, dict) and "questionText" in q:
                        lead_questions.append(q)
                gated = resolve_rsc_value(d.get("gated"), t_chunks)
                if isinstance(gated, dict) and "questionText" in gated:
                    lead_questions.append(gated)

    return {
        "t_chunks": t_chunks,
        "lead_questions": lead_questions,
        "initial_questions": initial_questions,
        "total": total,
        "total_pages": total_pages,
        "start_index": start_index,
        "source_key": source_key,
    }


def scrape_subject(url: str, page_delay: float = 0.08) -> dict[str, Any]:
    slug = url.rstrip("/").split("/")[-2]
    html1 = fetch_text(url)
    p1 = parse_page_questions(html1)
    title = extract_subject_title(html1, p1["t_chunks"], slug)

    questions_by_id: dict[str, dict[str, Any]] = {}
    ordered_questions: list[dict[str, Any]] = []

    def add_questions(items: list[dict[str, Any]]) -> int:
        added = 0
        for q in items:
            qid = str(q.get("id") or q.get("slug") or len(ordered_questions))
            if qid not in questions_by_id:
                questions_by_id[qid] = q
                ordered_questions.append(q)
                added += 1
        return added

    add_questions(p1["lead_questions"])
    add_questions(p1["initial_questions"])

    total_pages = p1["total_pages"]
    total_expected = p1["total"] if p1["total"] is not None else len(ordered_questions)
    page_new_counts: dict[int, int] = {1: len(ordered_questions)}

    def fetch_and_add_page(page: int) -> int:
        for attempt in range(3):
            if page_delay > 0:
                time.sleep(page_delay + random.uniform(0.0, page_delay * 0.5))
            page_url = url if page == 1 else f"{url}?page={page}"
            html_p = fetch_text(page_url)
            pp = parse_page_questions(html_p)
            if pp["total"] is not None:
                nonlocal total_expected
                total_expected = max(total_expected, pp["total"])
            got = pp["initial_questions"]
            if page == 1:
                added = add_questions(pp["lead_questions"]) + add_questions(got)
                return added
            # Non-last page should normally have 20 items; retry if empty or suspiciously short
            if page < total_pages and len(got) < 20 and attempt < 2:
                time.sleep(0.5 * (attempt + 1))
                continue
            return add_questions(got)
        return 0

    for page in range(2, total_pages + 1):
        page_new_counts[page] = fetch_and_add_page(page)

    # If still short of total_expected (e.g. non-deterministic SQL pagination ties), retry short pages
    for _pass in range(2):
        if len(ordered_questions) >= total_expected:
            break
        short_pages = [
            p for p in range(1, total_pages + 1)
            if (p == 1 and page_new_counts.get(1, 0) < min(total_expected, 24))
            or (1 < p < total_pages and page_new_counts.get(p, 0) < 20)
            or (p == total_pages)
        ]
        if not short_pages:
            short_pages = list(range(1, total_pages + 1))
        for p in short_pages:
            if len(ordered_questions) >= total_expected:
                break
            page_new_counts[p] = page_new_counts.get(p, 0) + fetch_and_add_page(p)

    # Sanity check for any unresolved $hex tokens
    unresolved = 0
    for q in ordered_questions:
        for k in ("questionText", "explanation"):
            v = q.get(k)
            if isinstance(v, str) and HEX_REF_RE.match(v):
                unresolved += 1

    complete = len(ordered_questions) >= total_expected and unresolved == 0

    return {
        "slug": slug,
        "title": title,
        "url": url,
        "sourceKey": p1["source_key"],
        "totalPages": total_pages,
        "totalExpected": total_expected,
        "totalScraped": len(ordered_questions),
        "unresolvedRefs": unresolved,
        "complete": complete,
        "scrapedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "questions": ordered_questions,
    }


def atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def build_exports(out_dir: Path) -> dict[str, Any]:
    subjects_dir = out_dir / "subjects"
    files = sorted(subjects_dir.glob("*.json"))
    index_entries: list[dict[str, Any]] = []
    all_questions: list[dict[str, Any]] = []
    unique_ids: set[str] = set()
    incomplete: list[dict[str, Any]] = []

    for fp in files:
        with fp.open("r", encoding="utf-8") as f:
            data = json.load(f)
        entry = {
            "slug": data["slug"],
            "title": data["title"],
            "url": data["url"],
            "sourceKey": data.get("sourceKey"),
            "totalPages": data.get("totalPages", 1),
            "totalExpected": data.get("totalExpected", 0),
            "totalScraped": data.get("totalScraped", 0),
            "unresolvedRefs": data.get("unresolvedRefs", 0),
            "complete": data.get("complete", False),
            "file": f"subjects/{fp.name}",
        }
        index_entries.append(entry)
        if not entry["complete"]:
            incomplete.append(entry)

        for q in data.get("questions", []):
            qid = q.get("id")
            if qid:
                unique_ids.add(qid)
            q_copy = dict(q)
            q_copy["subjectSlug"] = data["slug"]
            q_copy["subjectTitle"] = data["title"]
            all_questions.append(q_copy)

    summary = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "totalSubjects": len(index_entries),
        "completeSubjects": len(index_entries) - len(incomplete),
        "incompleteSubjects": len(incomplete),
        "totalSubjectQuestions": len(all_questions),
        "uniqueQuestionIds": len(unique_ids),
        "subjects": index_entries,
    }
    atomic_write_json(out_dir / "index.json", summary)

    # Write compact JSON for all_questions.json so it stays reasonable in size
    all_path = out_dir / "all_questions.json"
    tmp = all_path.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(all_questions, f, ensure_ascii=False)
    os.replace(tmp, all_path)

    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Scrape all subjects from qizhub.com")
    parser.add_argument(
        "--out",
        default=str(Path(__file__).resolve().parents[1] / "data" / "qizhub"),
        help="Output directory",
    )
    parser.add_argument("--workers", type=int, default=5, help="Concurrent subject workers")
    parser.add_argument("--delay", type=float, default=0.06, help="Delay between pages per worker (sec)")
    parser.add_argument("--limit", type=int, default=0, help="Limit number of subjects (0 = all)")
    parser.add_argument("--force", action="store_true", help="Re-scrape already complete subjects")
    args = parser.parse_args()

    out_dir = Path(args.out)
    subjects_dir = out_dir / "subjects"
    subjects_dir.mkdir(parents=True, exist_ok=True)

    urls = get_subject_urls()
    if args.limit > 0:
        urls = urls[: args.limit]
    print(f"Found {len(urls)} subject /cau-hoi URLs in sitemap.", flush=True)

    todo: list[str] = []
    skipped = 0
    for url in urls:
        slug = url.rstrip("/").split("/")[-2]
        fp = subjects_dir / f"{slug}.json"
        if not args.force and fp.exists():
            try:
                with fp.open("r", encoding="utf-8") as f:
                    existing = json.load(f)
                if existing.get("complete") is True:
                    skipped += 1
                    continue
            except Exception:
                pass
        todo.append(url)

    print(f"Already complete: {skipped} | Remaining to scrape: {len(todo)}", flush=True)

    lock = threading.Lock()
    done_count = skipped
    total_count = len(urls)
    errors: list[tuple[str, str]] = []
    t0 = time.time()

    def worker(url: str) -> None:
        nonlocal done_count
        slug = url.rstrip("/").split("/")[-2]
        try:
            result = scrape_subject(url, page_delay=args.delay)
            atomic_write_json(subjects_dir / f"{slug}.json", result)
            with lock:
                done_count += 1
                elapsed = time.time() - t0
                status = "OK" if result["complete"] else f"WARN(got={result['totalScraped']}/exp={result['totalExpected']},unref={result['unresolvedRefs']})"
                print(
                    f"[{done_count:3d}/{total_count}] {status} | {slug} | "
                    f"{result['totalScraped']}/{result['totalExpected']} q ({result['totalPages']}p) | {elapsed:.1f}s",
                    flush=True,
                )
        except Exception as e:
            with lock:
                done_count += 1
                errors.append((url, str(e)))
                print(f"[{done_count:3d}/{total_count}] ERROR | {slug} | {e}", flush=True)

    if todo:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = [ex.submit(worker, u) for u in todo]
            concurrent.futures.wait(futs)

    summary = build_exports(out_dir)
    elapsed = time.time() - t0
    print("\n=== SUMMARY ===", flush=True)
    print(
        f"Subjects: {summary['completeSubjects']}/{summary['totalSubjects']} complete "
        f"(errors={len(errors)}, incomplete={summary['incompleteSubjects']})",
        flush=True,
    )
    print(
        f"Questions: {summary['totalSubjectQuestions']} total entries, "
        f"{summary['uniqueQuestionIds']} unique IDs | elapsed={elapsed:.1f}s",
        flush=True,
    )
    print(f"Output dir: {out_dir}", flush=True)
    if errors:
        print("Errors:", errors, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
