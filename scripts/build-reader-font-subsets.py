#!/usr/bin/env python3
"""构建期生成 Glint 阅读正文两款中文字体子集。

输出（apps/mobile/assets/fonts/）：
    GlintReaderKai-Regular.ttf       ← 霞鹜文楷 Regular（lxgw/LxgwWenKai）
    GlintReaderFangSong-Regular.ttf  ← 朱雀仿宋 Regular（TrionesType/zhuque）
    LICENSES.md                      ← OFL 1.1 合规归档

字表 = ASCII/Latin-1 ∪ GB2312 全集 ∪ 排版符号区。
保留源字体已有的目标码点与正文所需的 OpenType 排版特性。

子集坐标按下列每 em 单位数（UPEM）重新量化，以满足文件大小预算：
    楷体   1000 → 864
    朱雀仿宋 1000 → 300

用法（可从任意 cwd 运行）：
    python scripts/build-reader-font-subsets.py

原件只下载到系统临时目录，构建结束总是自动清理（不保留源文件）。
"""

from __future__ import annotations

import hashlib
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem

REPO_ROOT = Path(__file__).resolve().parent.parent
FONT_DIR = REPO_ROOT / "apps" / "mobile" / "assets" / "fonts"

# 目标 2.5–3.5 MB，硬上限 4.5 MB
SIZE_MIN = 2_500_000
SIZE_TARGET_MAX = 3_500_000
SIZE_HARD_MAX = 4_500_000

LXGW_TAG = "v1.530"
LXGW_URL = f"https://github.com/lxgw/LxgwWenKai/releases/download/{LXGW_TAG}/LXGWWenKai-Regular.ttf"
LXGW_SHA256 = "2d73eea94ad808999d90c0000c239a84a33b09d4bc6ab6c5b8bbf1eda8a7fc8b"
LXGW_LICENSE_URL = f"https://raw.githubusercontent.com/lxgw/LxgwWenKai/{LXGW_TAG}/OFL.txt"

ZHUQUE_TAG = "v0.212"
ZHUQUE_URL = (
    f"https://github.com/TrionesType/zhuque/releases/download/{ZHUQUE_TAG}/ZhuqueFangsong-{ZHUQUE_TAG}.zip"
)
ZHUQUE_SHA256 = "bb8b661a7643d2296a72d9d10530a00949419c4e527fb61783f73c2ba1a8c062"
ZHUQUE_LICENSE_URL = f"https://raw.githubusercontent.com/TrionesType/zhuque/{ZHUQUE_TAG}/LICENSE.txt"
ALEGREYA_COPYRIGHT = (
    "Copyright 2011 The Alegreya Project Authors (https://github.com/huertatipografica/Alegreya)"
)

LXGW_RFNS = "霞鹜, 霞鶩, 落霞孤鹜, 落霞孤鶩, LXGW"
# 缩小 glyf 坐标以减少文件体积，保留所有已收录码点。
# 单次坐标取整的最大误差在 28dp 下分别约为 0.017dp 与 0.047dp。
TARGET_UPEM = {"kai": 864, "fangsong": 300}

SOURCES = {
    "kai": {
        "family": "GlintReaderKaiRegular",
        "output": "GlintReaderKai-Regular.ttf",
        "url": LXGW_URL,
        "sha256": LXGW_SHA256,
        "license_url": LXGW_LICENSE_URL,
        "tag": LXGW_TAG,
        "repo": "lxgw/LxgwWenKai",
        "orig_name": "LXGWWenKai-Regular.ttf",
        "zip_member": None,
    },
    "fangsong": {
        "family": "GlintReaderFangSongRegular",
        "output": "GlintReaderFangSong-Regular.ttf",
        "url": ZHUQUE_URL,
        "sha256": ZHUQUE_SHA256,
        "license_url": ZHUQUE_LICENSE_URL,
        "tag": ZHUQUE_TAG,
        "repo": "TrionesType/zhuque",
        "orig_name": "ZhuqueFangsong-v0.212.zip",
        "zip_member": "ZhuqueFangsong-Regular.ttf",
    },
}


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


def build_ascii_latin_codes() -> set[int]:
    return set(range(0x20, 0x7F)) | set(range(0xA0, 0x100))


def download(url: str, dest: Path) -> None:
    print(f"下载：{url}")
    req = urllib.request.Request(url, headers={"User-Agent": "glint-reader-font-subset/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, dest.open("wb") as f:
        shutil.copyfileobj(resp, f, length=1024 * 1024)


def verify_sha256(path: Path, expected: str) -> None:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    got = h.hexdigest()
    if got != expected:
        die(f"SHA-256 校验失败：{path.name}\n  期望 {expected}\n  实得 {got}")
    print(f"SHA-256 校验通过：{path.name}")


def update_font_names(font: TTFont, family: str, version: str, license_text: str) -> None:
    names = font["name"]
    local_names = {
        1: family, 2: "Regular", 3: f"{family};{version}", 4: family, 6: family,
        13: license_text, 14: "https://openfontlicense.org", 16: family, 17: "Regular",
    }
    # APK 只分发字体资源，license name record 同时携带完整版权与许可原文。
    names.names = [entry for entry in names.names if entry.nameID not in local_names]
    for name_id, value in local_names.items():
        names.setName(value, name_id, 3, 1, 0x409)


def subset_font(src: Path, dst: Path, unicodes: list[int]) -> None:
    font = TTFont(str(src))
    opts = subset.Options()
    # 阅读正文所需「必要」OpenType layout features：
    # ccmp/locl 字形构成与本地化；mark/mkmk 标点与符号定位；
    # vert/vertv2/vrt2 中文竖排；kern/liga/calt 西文排版；rlig 复杂文字连字。
    opts.layout_features = [
        "ccmp", "locl", "mark", "mkmk", "kern", "liga", "calt", "rlig",
        "vert", "vertv2", "vrt2",
    ]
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
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)

    dst.parent.mkdir(parents=True, exist_ok=True)
    font.recalcTimestamp = False
    font.save(str(dst))
    font.close()


def build_one(key: str, meta: dict, requested: set[int], gb2312: set[int], tmp: Path) -> dict:
    print(f"\n===== {meta['family']} =====")
    raw = tmp / meta["orig_name"]
    download(meta["url"], raw)
    verify_sha256(raw, meta["sha256"])
    source_bytes = raw.stat().st_size

    src_ttf = raw
    member = meta["zip_member"]
    if member is not None:
        src_ttf = tmp / Path(member).name
        with zipfile.ZipFile(raw) as archive, archive.open(member) as source, src_ttf.open("wb") as output:
            shutil.copyfileobj(source, output)
        print(f"zip 内命中：{member}")

    with TTFont(src_ttf) as source_font:
        source_cmap = set(source_font.getBestCmap() or {})
        source_upem = source_font["head"].unitsPerEm
    present = requested & source_cmap
    absent = sorted(requested - source_cmap)
    print(f"请求码点 {len(requested)}，源字体命中 {len(present)}，缺失 {len(absent)}")

    out_path = tmp / "staged" / meta["output"]
    subset_font(src_ttf, out_path, sorted(present))
    upem = TARGET_UPEM[key]
    license_text = (tmp / f"license_{key}.txt").read_text(encoding="utf-8").rstrip()
    if key == "fangsong":
        license_text = f"{ALEGREYA_COPYRIGHT}\n{license_text}"
    with TTFont(out_path, recalcTimestamp=False) as font:
        scale_upem(font, upem)
        update_font_names(font, meta["family"], meta["tag"], license_text)
        font.save(out_path)

    out_bytes = out_path.stat().st_size
    with TTFont(out_path) as font:
        out_cmap = set(font.getBestCmap() or {})
        fam_names = {font["name"].getDebugName(i) for i in (1, 4, 6, 16)}
    if not present or not present <= out_cmap:
        die(f"子集丢失已收录目标码点：{meta['output']}")
    if fam_names != {meta['family']}:
        die(f"字体内部名称校验失败：{sorted(fam_names)}")
    if out_bytes > SIZE_HARD_MAX:
        die(f"{meta['output']} 为 {out_bytes:,} 字节，超过硬上限 {SIZE_HARD_MAX:,}")

    covered = len(present & out_cmap)
    gb_in_source = len(gb2312 & source_cmap)
    gb_covered = len(gb2312 & out_cmap)
    coverage = covered / len(present) * 100.0
    print(f"源文件字节数：{source_bytes:,}（{meta['orig_name']}）")
    print(f"产物字节数：{out_bytes:,}")
    print(f"UPEM：{source_upem} → {upem}（28dp 时单次取整误差 ≤ {14 / upem:.4f}dp）")
    print(f"目标码点保留：{covered}/{len(present)} = {coverage:.2f}%")
    print(f"GB2312：{gb_covered}/{len(gb2312)} = {gb_covered / len(gb2312):.2%}，"
          f"保留源字体已有的 {gb_in_source} 个码点")
    if not (SIZE_MIN <= out_bytes <= SIZE_TARGET_MAX):
        print(f"产物超出目标区间 {SIZE_MIN:,}–{SIZE_TARGET_MAX:,} 字节，符合硬上限。")

    return {
        "key": key,
        "family": meta["family"],
        "output": meta["output"],
        "src_bytes": source_bytes,
        "out_bytes": out_bytes,
        "present": len(present),
        "covered": covered,
        "coverage": coverage,
        "gb_all": len(gb2312),
        "gb_in_source": gb_in_source,
        "gb_covered": gb_covered,
        "cmap_total": len(out_cmap),
        "upem": upem,
        "absent": absent,
    }


def write_licenses(tmp: Path, results: list[dict]) -> None:
    kai_lic = (tmp / "license_kai.txt").read_text(encoding="utf-8")
    zq_lic = (tmp / "license_fangsong.txt").read_text(encoding="utf-8")
    r = {x["key"]: x for x in results}

    def table_row(key: str) -> str:
        m = SOURCES[key]
        x = r[key]
        return (
            f"| {m['family']} | {m['repo']}@{m['tag']} | {m['orig_name']} | "
            f"{x['src_bytes']:,} | {m['output']} | {x['out_bytes']:,} | "
            f"{x['upem']} |"
        )

    lines = [
        "# Reader Font Licenses",
        "",
        "本目录下阅读正文字体子集均以 SIL Open Font License 1.1（OFL 1.1）授权，",
        "由官方发行版本裁剪生成。以下为完整 OFL 1.1 原文、来源与 Reserved Font Name（RFN）说明。",
        "",
        "## 来源与产物",
        "",
        "| 内部 family | 上游仓库@tag | 原始文件名 | 原始字节 | 产物文件 | 产物字节 | 目标 UPEM |",
        "|---|---|---|---|---|---|---|",
        table_row("kai"),
        table_row("fangsong"),
        "",
        "为满足资源大小预算，脚本使用 fontTools `scale_upem` 重新量化轮廓坐标。",
        "按 28dp 字号换算，楷体与仿宋的单次坐标取整误差分别不超过 0.017dp 与 0.047dp。",
        "每份 TTF 的 OpenType `name` 表也保存完整版权声明及 OFL 1.1 文本。",
        "",
        "### 霞鹜文楷（LXGW WenKai）",
        "",
        f"- 上游：<https://github.com/lxgw/LxgwWenKai>，发行 tag `{LXGW_TAG}`",
        f"- 原始文件：`LXGWWenKai-Regular.ttf`（sha256 `{LXGW_SHA256}`）",
        f"- 许可证原文：<https://raw.githubusercontent.com/lxgw/LxgwWenKai/{LXGW_TAG}/OFL.txt>",
        "- 版权：Copyright 2021-2026 LXGW；含 Fontworks Klee（Copyright 2020 The Klee Project Authors）",
        f"- RFN：`{LXGW_RFNS}`。本项目子集为 Modified Version，内部 family 重命名为",
        "  `GlintReaderKaiRegular`，未使用任何保留字体名，符合 OFL 1.1 第 3 条。",
        "",
        "### 朱雀仿宋（Zhuque Fangsong）",
        "",
        f"- 上游：<https://github.com/TrionesType/zhuque>，发行 tag `{ZHUQUE_TAG}`",
        f"- 原始文件：`ZhuqueFangsong-{ZHUQUE_TAG}.zip`（sha256 `{ZHUQUE_SHA256}`）",
        f"  压缩包内的字体为 `{SOURCES['fangsong']['zip_member']}`。",
        f"- 许可证原文：<https://raw.githubusercontent.com/TrionesType/zhuque/{ZHUQUE_TAG}/LICENSE.txt>",
        "- 版权：Copyright (c) 2023, Zhejiang JadeFoci Techonology Co. LTD (https://www.jadefoci.com/)",
        f"- 西文与部分符号源自 Alegreya，同按 OFL 1.1 授权。{ALEGREYA_COPYRIGHT}。",
        "  <https://github.com/TrionesType/zhuque/blob/v0.212/README.md> · "
        "<https://github.com/huertatipografica/Alegreya/blob/master/OFL.txt>",
        "- RFN 说明：朱雀仿宋 v0.212 的 LICENSE.txt 原文为标准 OFL 1.1 文本，未附带",
        "  \"with Reserved Font Name\" 声明，即上游未保留任何 Reserved Font Name。",
        "  本项目子集为 Modified Version，内部 family 重命名为 `GlintReaderFangSongRegular`，",
        "  不涉及任何 RFN 限制；OFL 1.1 第 2、5 条（保留版权与许可证声明、整体同许可分发）照常适用。",
        "",
        "裁剪字表覆盖 ASCII、Latin-1、GB2312 与排版标点中上游已有的码点。",
        "保留阅读正文所需 OpenType layout features（ccmp/locl/mark/mkmk/kern/liga/calt/rlig/vert/vertv2/vrt2）。",
        "",
        "---",
        "",
        "## OFL 1.1 原文（霞鹜文楷 OFL.txt）",
        "",
        "```text",
        kai_lic.rstrip(),
        "```",
        "",
        "---",
        "",
        "## OFL 1.1 原文（朱雀仿宋 LICENSE.txt）",
        "",
        "```text",
        zq_lic.rstrip(),
        "```",
    ]
    out = tmp / "staged" / "LICENSES.md"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print("已生成 LICENSES.md")


def main() -> int:
    gb2312 = build_gb2312_codes()
    requested = build_ascii_latin_codes() | gb2312 | build_typography_codes()
    results: list[dict] = []
    with tempfile.TemporaryDirectory(prefix="glint-reader-fonts-") as workdir:
        tmp = Path(workdir)
        for key, meta in SOURCES.items():
            download(meta["license_url"], tmp / f"license_{key}.txt")
            results.append(build_one(key, meta, requested, gb2312, tmp))
        write_licenses(tmp, results)

        FONT_DIR.mkdir(parents=True, exist_ok=True)
        for name in [*(item["output"] for item in results), "LICENSES.md"]:
            target = FONT_DIR / name
            shutil.copy2(tmp / "staged" / name, target)
            print(f"写入 {target.relative_to(REPO_ROOT)}（{target.stat().st_size:,} B）")
    print("已清理临时源文件")

    print("\n===== 汇总 =====")
    for x in results:
        print(
            f"{x['family']}: 产物 {x['out_bytes']:,} 字节, UPEM {x['upem']}, "
            f"覆盖率 {x['coverage']:.2f}% ({x['covered']}/{x['present']}), "
            f"GB2312 源可用 {x['gb_covered']}/{x['gb_in_source']}"
            f"（全集 {x['gb_covered']}/{x['gb_all']}）, cmap 总数 {x['cmap_total']}"
        )
        if x["absent"]:
            preview = " ".join(f"U+{c:04X}" for c in x["absent"][:20])
            more = "" if len(x["absent"]) <= 20 else f" …（共 {len(x['absent'])} 个）"
            print(f"  源字体缺失码点：{preview}{more}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
