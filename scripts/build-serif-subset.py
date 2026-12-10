#!/usr/bin/env python3
"""构建期生成 Glint 中文衬线字体子集（GlintSerifSC-Regular.ttf）。

输入：node_modules/@expo-google-fonts/noto-serif-sc 下的全量 Noto Serif SC TTF。
输出：apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf（目标 2.0–4.0 MB）。

字表 = ASCII/Latin-1 ∪ GB2312 全集 ∪ 排版符号区 ∪ 仓库真实文本中用到的码点
（后者仅保留源字体 cmap 中实际存在的码点）。

用法（可从任意 cwd 运行）：
    python scripts/build-serif-subset.py
"""

from __future__ import annotations

import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_FONT = (
    REPO_ROOT
    / "node_modules"
    / "@expo-google-fonts"
    / "noto-serif-sc"
    / "400Regular"
    / "NotoSerifSC_400Regular.ttf"
)
OUTPUT_FONT = REPO_ROOT / "apps" / "mobile" / "assets" / "fonts" / "GlintSerifSC-Regular.ttf"

# 固定扫描目录（必须存在）与可选示范书目录（存在才扫）。
FIXED_SCAN_DIRS = [
    (REPO_ROOT / "packages" / "core" / "src" / "copy", {".ts", ".tsx", ".json"}),
    (REPO_ROOT / "apps" / "mobile" / "app", {".ts", ".tsx", ".json"}),
    (REPO_ROOT / "apps" / "mobile" / "src", {".ts", ".tsx", ".json"}),
]
OPTIONAL_SCAN_DIRS = [
    (
        REPO_ROOT / "apps" / "mobile" / "assets" / "demo-books",
        {".json", ".txt", ".md", ".ts"},
    ),
    (
        REPO_ROOT / "packages" / "core" / "assets" / "demo-books",
        {".json", ".txt", ".md", ".ts"},
    ),
    (
        REPO_ROOT / "packages" / "core" / "src" / "demo-books",
        {".json", ".txt", ".md", ".ts"},
    ),
]
SKIP_DIR_NAMES = {"node_modules", ".expo", "__typetests__"}

SIZE_MIN = 2_000_000
SIZE_MAX = 4_000_000


def die(msg: str):
    print(f"[error] {msg}", file=sys.stderr)
    raise SystemExit(1)


def build_gb2312_codes() -> set[int]:
    """GB2312 全集：0xA1..0xF7 区 × 0xA1..0xFE 位，跳过非法区位。"""
    codes: set[int] = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            codes.add(ord(ch))
    return codes


def build_typography_codes() -> set[int]:
    codes: set[int] = set()
    for start, end in (
        (0x2000, 0x206F),
        (0x3000, 0x303F),
        (0xFF01, 0xFF65),
    ):
        codes.update(range(start, end + 1))
    codes.update(ord(ch) for ch in "←↑→↓↔✓✔✕✗★☆")
    return codes


def iter_text_files(root: Path, exts: set[str]):
    """递归产出目录下指定扩展名的文件，跳过 SKIP_DIR_NAMES。"""
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.is_dir():
            if entry.name in SKIP_DIR_NAMES:
                continue
            yield from iter_text_files(entry, exts)
        elif entry.is_file() and entry.suffix.lower() in exts:
            yield entry


def describe(path_value: Path) -> str:
    """相对仓库根显示路径；不在仓库内时回退为绝对路径。"""
    try:
        return str(path_value.relative_to(REPO_ROOT))
    except ValueError:
        return str(path_value)


def scan_repo_text() -> tuple[set[int], int]:
    """扫描仓库真实文本，返回 (码点集合, 文件数)。"""
    codes: set[int] = set()
    files = 0

    def scan_dir(root: Path, exts: set[str], required: bool) -> None:
        nonlocal files
        if not root.is_dir():
            if required:
                die(f"必需扫描目录不存在：{describe(root)}")
            return
        for file_path in iter_text_files(root, exts):
            try:
                text = file_path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as exc:
                die(f"无法以 UTF-8 读取 {describe(file_path)}：{exc}")
            files += 1
            for ch in text:
                code = ord(ch)
                if code >= 0x20:
                    codes.add(code)

    for root, exts in FIXED_SCAN_DIRS:
        scan_dir(root, exts, required=True)
    for root, exts in OPTIONAL_SCAN_DIRS:
        scan_dir(root, exts, required=False)
    return codes, files


def main() -> int:
    if not SOURCE_FONT.is_file():
        die(f"源字体不存在：{describe(SOURCE_FONT)}（请先安装根 devDependency）")

    font = TTFont(str(SOURCE_FONT))
    cmap = font.getBestCmap() or {}
    cmap_codes = set(cmap.keys())

    ascii_latin = set(range(0x20, 0x7F)) | set(range(0xA0, 0x100))
    gb2312_codes = build_gb2312_codes()
    typography_codes = build_typography_codes()
    scanned_codes, scanned_files = scan_repo_text()

    scanned_hit = {c for c in scanned_codes if c in cmap_codes}
    scanned_dropped = sorted(scanned_codes - scanned_hit)

    requested = ascii_latin | gb2312_codes | typography_codes | scanned_hit
    requested_codes = sorted(requested)
    present = [c for c in requested_codes if c in cmap_codes]
    absent = [c for c in requested_codes if c not in cmap_codes]

    print(f"仓库根：{REPO_ROOT}")
    print(f"源字体：{describe(SOURCE_FONT)}")
    print(f"字表分组：ASCII+Latin1 {len(ascii_latin)} / GB2312 {len(gb2312_codes)} / 排版符号 {len(typography_codes)}")
    print(f"扫描文件数：{scanned_files}")
    print(f"扫描得到码点：{len(scanned_codes)}，命中源字体 cmap：{len(scanned_hit)}，被 cmap 过滤：{len(scanned_dropped)}")
    if scanned_dropped:
        preview = " ".join(f"U+{c:04X}" for c in scanned_dropped[:20])
        more = "" if len(scanned_dropped) <= 20 else f" …（共 {len(scanned_dropped)} 个）"
        print(f"  被过滤码点：{preview}{more}")
    print(f"请求码点数：{len(requested_codes)}")
    print(f"原字体 cmap 命中数：{len(present)}")
    print(f"被 cmap 过滤掉：{len(absent)}")
    if absent:
        preview = " ".join(f"U+{c:04X}" for c in absent[:20])
        more = "" if len(absent) <= 20 else f" …（共 {len(absent)} 个）"
        print(f"  源字体缺失码点：{preview}{more}")

    opts = subset.Options()
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    opts.name_legacy = True
    opts.name_languages = ["*"]
    opts.notdef_glyph = True
    opts.notdef_outline = True
    opts.recalc_timestamp = False
    opts.glyph_names = False
    opts.symbol_cmap = False
    opts.legacy_cmap = False

    subsetter = subset.Subsetter(options=opts)
    subsetter.populate(unicodes=present)
    subsetter.subset(font)

    OUTPUT_FONT.parent.mkdir(parents=True, exist_ok=True)
    # recalcTimestamp=False 是 TTFont 实例属性（保存阶段使用），保证重跑产物字节级一致。
    font.recalcTimestamp = False
    font.save(str(OUTPUT_FONT))
    font.close()

    src_bytes = SOURCE_FONT.stat().st_size
    out_bytes = OUTPUT_FONT.stat().st_size
    out_mb = out_bytes / (1024 * 1024)

    out_font = TTFont(str(OUTPUT_FONT))
    out_cmap = set((out_font.getBestCmap() or {}).keys())
    out_font.close()

    covered = sum(1 for c in present if c in out_cmap)
    coverage = (covered / len(present) * 100.0) if present else 100.0
    gb_covered = sum(1 for c in gb2312_codes if c in out_cmap)

    print(f"源 TTF 字节数：{src_bytes:,}")
    print(f"产物字节数：{out_bytes:,}")
    print(f"产物 MB：{out_mb:.3f}")
    print(
        "字母表 cmap 覆盖率自检："
        f"{covered}/{len(present)} = {coverage:.2f}%；"
        f"GB2312 覆盖 {gb_covered}/{len(gb2312_codes)}；"
        f"产物 cmap 码点总数 {len(out_cmap)}"
    )

    if not (SIZE_MIN <= out_bytes <= SIZE_MAX):
        print(
            f"WARNING: 产物字节数 {out_bytes:,} 不在 {SIZE_MIN:,}–{SIZE_MAX:,} 区间内"
            "（请检查 GB2312 与排版符号区段是否完整，修正后可重跑本脚本）。"
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

