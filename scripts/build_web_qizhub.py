#!/usr/bin/env python3
"""Convert scraped QizHub subjects into lazy-loaded web datasets and TS catalog.

Reads:
  data/qizhub/index.json
  data/qizhub/subjects/*.json

Writes:
  public/qizhub/<slug>.json      (133 compact Question[] JSON files)
  src/data/qizhub_catalog.ts     (typed metadata catalog for all 133 subjects)
"""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = ROOT / "data" / "qizhub"
PUBLIC_OUT = ROOT / "public" / "qizhub"
CATALOG_OUT = ROOT / "src" / "data" / "qizhub_catalog.ts"

CODE_RE = re.compile(r"\b([A-Z]{2,4}\d{3}[a-zA-Z]?)\b")

# Clean display codes for the 16 subjects whose titles don't embed a standard FPT course code
SLUG_CODE_FALLBACK: dict[str, str] = {
    "kinh-te-chinh-tri-mac-lenin": "MLN122",
    "philosophy-of-marxism-leninism-triet-hoc-mac-le-nin": "MLN111",
    "software-architecture-and-design-kien-truc-and-thiet-ke-phan-mem": "SWD392",
    "server-side-development-with-nodejs-express-and-mongodb": "SDN302",
    "tich-hop-ung-dung-trang-don-voi-spring-boot-integrate-single-page-application-wi": "SBA301-SB",
    "advanced-cross-platform-application-programming-with-net-lap-trinh-ung-dung-da-n": "PRN222",
    "lap-trinh-di-dong-flutter-mobile-programming": "FLUTTER",
    "mobile-programming-lap-trinh-di-dong": "PRM392",
    "multiplatform-mobile-app-development-phat-trien-ung-dung-di-dong-da-nen-tang": "MMA301",
    "game-programming-with-c-lap-trinh-game-voi-c-0zvr": "PRU212",
    "import-export-xuat-nhap-khau": "XNK",
    "international-finance": "INT-FIN",
    "international-payment": "INT-PAY",
    "supply-chain-management": "SCM",
    "nhap-mon-kinh-doanh-quoc-te": "KDQT",
    "advanced-business-communication": "BUS-COM",
}

CATEGORY_STYLES: dict[str, dict[str, str]] = {
    "cntt": {
        "icon": "💻",
        "badgeClass": "badge-react",
        "themeColor": "#38bdf8",
        "gradient": "linear-gradient(135deg, #0284c7 0%, #38bdf8 50%, #818cf8 100%)",
    },
    "an-toan-mang": {
        "icon": "🛡️",
        "badgeClass": "badge-sec",
        "themeColor": "#10b981",
        "gradient": "linear-gradient(135deg, #047857 0%, #10b981 50%, #06b6d4 100%)",
    },
    "ai-du-lieu": {
        "icon": "🤖",
        "badgeClass": "badge-ai",
        "themeColor": "#a855f7",
        "gradient": "linear-gradient(135deg, #7e22ce 0%, #a855f7 50%, #ec4899 100%)",
    },
    "kinh-te": {
        "icon": "📊",
        "badgeClass": "badge-biz",
        "themeColor": "#f59e0b",
        "gradient": "linear-gradient(135deg, #d97706 0%, #f59e0b 50%, #10b981 100%)",
    },
    "marketing": {
        "icon": "📣",
        "badgeClass": "badge-mkt",
        "themeColor": "#ec4899",
        "gradient": "linear-gradient(135deg, #be185d 0%, #ec4899 50%, #f59e0b 100%)",
    },
    "ly-luan-luat": {
        "icon": "⭐",
        "badgeClass": "badge-hcm",
        "themeColor": "#ef4444",
        "gradient": "linear-gradient(135deg, #b91c1c 0%, #ef4444 50%, #f59e0b 100%)",
    },
    "ky-nang-ngon-ngu": {
        "icon": "🎓",
        "badgeClass": "badge-skill",
        "themeColor": "#6366f1",
        "gradient": "linear-gradient(135deg, #4338ca 0%, #6366f1 50%, #38bdf8 100%)",
    },
}


def extract_code(slug: str, title: str) -> str:
    if slug in SLUG_CODE_FALLBACK:
        return SLUG_CODE_FALLBACK[slug]
    m = CODE_RE.search(title)
    if m:
        return m.group(1).upper()
    m2 = CODE_RE.search(slug.upper())
    if m2:
        return m2.group(1).upper()
    return slug.split("-")[0].upper()[:10]


def classify_category(code: str, slug: str, title: str) -> str:
    text = f"{code} {slug} {title}".lower()
    prefix = re.match(r"^([a-z]+)", code.lower())
    p = prefix.group(1) if prefix else ""

    if p in {"iaa", "iam", "iap", "cry", "hod", "nwc", "osp", "dbs", "spm", "ces"} or any(
        k in text for k in ["an toàn thông tin", "mật mã", "mã độc", "thâm nhập", "mạng", "network", "security", "an ninh"]
    ):
        return "an-toan-mang"

    if p in {"ada", "ail", "aie", "aid", "cpv", "dap", "dat", "mai", "mas", "mds"} or any(
        k in text for k in ["học máy", "trí tuệ nhân tạo", "tensorflow", "thị giác máy tính", "xác suất", "thống kê", "phân tích dữ liệu", "ttnt", "ai "]
    ):
        return "ai-du-lieu"

    if p in {"mln", "hcm", "vnr", "vnc", "law", "ipr", "lae", "ite"} or any(
        k in text for k in ["mác", "hồ chí minh", "lịch sử đảng", "văn hóa việt nam", "luật", "đạo đức", "marxism"]
    ):
        return "ly-luan-luat"

    if p in {"mkt", "dma", "ads", "cam", "caa", "cco", "ccm", "csp", "pre", "rmc", "evn", "etb", "aet", "pst", "wdu"} or any(
        k in text for k in ["marketing", "truyền thông", "quảng cáo", "quan hệ công chúng", "thương hiệu", "sự kiện", "mỹ học", "phối cảnh", "uiux", "seo"]
    ):
        return "marketing"

    if p in {"eco", "fin", "acc", "mgt", "mkg", "hrm", "scm", "log", "glt", "gli", "ibc", "iom", "bkg", "bps", "bdt", "isc", "pmg", "rmb"} or any(
        k in text for k in ["kinh tế", "tài chính", "kế toán", "quản trị", "quản lý", "nhân sự", "logistics", "xuất nhập khẩu", "hải quan", "supply chain", "international", "kinh doanh", "thương mại", "thu mua"]
    ):
        return "kinh-te"

    if p in {"ssl", "ssa", "ssg", "dps", "trs", "ent", "enw"} or any(
        k in text for k in ["tiếng anh", "kỹ năng", "diễn thuyết", "giao tiếp", "business communication", "nghiên cứu"]
    ):
        return "ky-nang-ngon-ngu"

    return "cntt"


def convert_question(idx: int, raw: dict[str, Any]) -> dict[str, Any]:
    choices: list[str] = list(raw.get("choices") or [])
    correct_answers: list[str] = list(raw.get("correctAnswers") or [])

    # Map correct answer strings to option indices (preserving unique matched indices)
    matched_indices: list[int] = []
    for ans_text in correct_answers:
        for i, ch in enumerate(choices):
            if ch == ans_text and i not in matched_indices:
                matched_indices.append(i)
                break
    if not matched_indices and choices:
        matched_indices = [0]

    matched_indices.sort()
    answer: int | list[int] = matched_indices[0] if len(matched_indices) == 1 else matched_indices

    out: dict[str, Any] = {
        "id": idx,
        "question": raw.get("questionText") or "",
        "options": choices,
        "answer": answer,
    }
    expl = (raw.get("explanation") or "").strip()
    if expl:
        out["explanation"] = expl
    ch = (raw.get("chapter") or "").strip()
    if ch:
        out["chapter"] = ch
    return out


def main() -> None:
    index_data = json.loads((SRC_DIR / "index.json").read_text(encoding="utf-8"))
    PUBLIC_OUT.mkdir(parents=True, exist_ok=True)

    # Remove stale files if any
    for old in PUBLIC_OUT.glob("*.json"):
        old.unlink()

    catalog_entries: list[dict[str, Any]] = []
    total_q = 0
    total_multi = 0
    cat_counter: Counter[str] = Counter()

    # Sort by totalScraped desc, then title asc for great default browsing
    subjects_sorted = sorted(
        index_data["subjects"],
        key=lambda s: (-s["totalScraped"], s["title"].lower()),
    )

    for s in subjects_sorted:
        slug = s["slug"]
        raw_sub = json.loads((SRC_DIR / s["file"]).read_text(encoding="utf-8"))
        raw_questions = raw_sub.get("questions") or []

        converted = [convert_question(i + 1, q) for i, q in enumerate(raw_questions)]
        for cq in converted:
            if isinstance(cq["answer"], list):
                total_multi += 1
        total_q += len(converted)

        # Write compact JSON to public/qizhub/<slug>.json
        out_file = PUBLIC_OUT / f"{slug}.json"
        out_file.write_text(
            json.dumps(converted, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

        # Gather distinct chapters in order of appearance
        chapters: list[str] = []
        seen_ch: set[str] = set()
        for cq in converted:
            ch = cq.get("chapter")
            if ch and ch not in seen_ch:
                seen_ch.add(ch)
                chapters.append(ch)

        title = raw_sub.get("title") or slug
        code = extract_code(slug, title)
        category = classify_category(code, slug, title)
        cat_counter[category] += 1
        style = CATEGORY_STYLES[category]

        n_q = len(converted)
        n_ch = len(chapters)
        n_sets = max(1, (n_q + 49) // 50)
        subtitle = (
            f"{n_q} câu hỏi • {n_ch} chủ đề • {n_sets} bộ luyện (50 câu/bộ)"
            if n_q > 50
            else f"{n_q} câu hỏi • {n_ch} chủ đề • Có lời giải chi tiết"
        )
        sample_chs = ", ".join(chapters[:3])
        if len(chapters) > 3:
            sample_chs += f" (+{len(chapters) - 3} chủ đề khác)"
        description = (
            f"Ngân hàng {n_q} câu hỏi trắc nghiệm môn {title} kèm lời giải chi tiết tiếng Việt. "
            + (f"Bao gồm: {sample_chs}." if sample_chs else "")
        )

        catalog_entries.append(
            {
                "id": f"qh_{slug}",
                "code": code,
                "title": title,
                "subtitle": subtitle,
                "description": description,
                "icon": style["icon"],
                "badgeClass": style["badgeClass"],
                "themeColor": style["themeColor"],
                "gradient": style["gradient"],
                "category": category,
                "chapterCount": n_ch,
                "source": "qizhub",
                "dataUrl": f"./qizhub/{slug}.json",
                "totalQuestions": n_q,
                "questions": [],
            }
        )

    ts_content = (
        "// Auto-generated by scripts/build_web_qizhub.py — DO NOT EDIT MANUALLY\n"
        "import { Subject } from './types';\n\n"
        "export interface QizHubCategoryMeta {\n"
        "  id: string;\n"
        "  label: string;\n"
        "  icon: string;\n"
        "}\n\n"
        "export const QIZHUB_CATEGORIES: QizHubCategoryMeta[] = [\n"
        "  { id: 'all', label: 'Tất cả nhóm ngành', icon: '📚' },\n"
        "  { id: 'cntt', label: 'CNTT & Lập trình', icon: '💻' },\n"
        "  { id: 'an-toan-mang', label: 'ATTT & Mạng', icon: '🛡️' },\n"
        "  { id: 'ai-du-lieu', label: 'AI & Dữ liệu', icon: '🤖' },\n"
        "  { id: 'kinh-te', label: 'Kinh tế & QTKD', icon: '📊' },\n"
        "  { id: 'marketing', label: 'Marketing & TT', icon: '📣' },\n"
        "  { id: 'ly-luan-luat', label: 'Lý luận & Luật', icon: '⭐' },\n"
        "  { id: 'ky-nang-ngon-ngu', label: 'Kỹ năng & NN', icon: '🎓' },\n"
        "];\n\n"
        f"export const QIZHUB_SUBJECTS: Subject[] = {json.dumps(catalog_entries, ensure_ascii=False, indent=2)};\n"
    )
    CATALOG_OUT.write_text(ts_content, encoding="utf-8")

    total_mb = sum(f.stat().st_size for f in PUBLIC_OUT.glob("*.json")) / (1024 * 1024)
    print(f"Generated {len(catalog_entries)} subjects -> {PUBLIC_OUT} ({total_mb:.2f} MB total)")
    print(f"Total questions: {total_q} (multi-choice: {total_multi})")
    print(f"Catalog written: {CATALOG_OUT} ({CATALOG_OUT.stat().st_size / 1024:.1f} KB)")
    print("Categories:", dict(cat_counter))


if __name__ == "__main__":
    main()
