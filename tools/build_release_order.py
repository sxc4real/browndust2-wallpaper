"""生成棕色尘埃2角色与皮肤的「最新更新」排序索引 release_order.json。

依据（按可靠度降序）：
1. resources/metadata/bd2_bundles_HD_*.tsv 多份官方历史 CDN 快照：
   对比各资源首次出现的快照日期（YYYY-MM-DD），精确反映真实实装批次。
2. skins.json / ships.json 的官方递增序号 sort（同批次内精排，新服饰编号更大）。
3. 最近一次快照相对前一快照的新增服饰清单（供设置页「图鉴与数据更新」展示）。

运行：python tools/build_release_order.py
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MD = ROOT / "resources" / "metadata"
OUT = MD / "release_order.json"

BUNDLE_DATE_RE = re.compile(r"bd2_bundles_HD_(\d{4})(\d{2})(\d{2})\d*\.tsv$", re.I)
# 从 bundle 文件名提取角色/服饰 key，如 char068092、cutscene_char068092、illust_char068002
KEY_RE = re.compile(r"((?:cutscene_)?(?:dating|special|char)\d{4,6}[a-z0-9_]*)", re.I)


def _extract_bundle_keys(tsv_path: Path) -> set[str]:
    keys: set[str] = set()
    try:
        with tsv_path.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                name = line.split("\t", 1)[0].strip().lower()
                if not name:
                    continue
                for m in KEY_RE.finditer(name):
                    tok = m.group(1)
                    # 去掉尾部 hash/assets 拼接
                    tok = re.split(r"(?:_assets|_all|_[0-9a-f]{16,})", tok, maxsplit=1)[0]
                    if tok:
                        keys.add(tok)
    except Exception:  # noqa: BLE001
        pass
    return keys


def _snapshot_list() -> list[tuple[str, Path]]:
    snaps: list[tuple[str, Path]] = []
    for p in MD.glob("bd2_bundles_HD_*.tsv"):
        m = BUNDLE_DATE_RE.search(p.name)
        if not m:
            continue
        date_str = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
        snaps.append((date_str, p))
    snaps.sort(key=lambda x: (x[0], x[1].name))
    return snaps


def _date_num(date_str: str) -> int:
    try:
        return int(date_str.replace("-", ""))
    except Exception:  # noqa: BLE001
        return 0


def _skin_match_keys(skin: dict) -> list[str]:
    out: list[str] = []
    for field in ("painting", "bundle"):
        v = str(skin.get(field) or "").strip().lower()
        if v:
            out.append(v)
            # 去掉 static 立绘尾号 illust_char100101_4 -> char100101
            m = re.match(r"illust_(char\d+)", v)
            if m:
                out.append(m.group(1))
    # 约会/尊爵前缀兜底
    m2 = re.search(r"(char\d{4,6})", " ".join(out))
    if m2:
        out.append(m2.group(1))
    return out


def main() -> int:
    skins = json.loads((MD / "skins.json").read_text(encoding="utf-8")) if (MD / "skins.json").is_file() else []
    ships = json.loads((MD / "ships.json").read_text(encoding="utf-8")) if (MD / "ships.json").is_file() else []

    snaps = _snapshot_list()
    first_seen: dict[str, str] = {}
    prev_keys: set[str] = set()
    latest_date = snaps[-1][0] if snaps else ""
    latest_new_keys: set[str] = set()

    for idx, (date_str, path) in enumerate(snaps):
        ks = _extract_bundle_keys(path)
        for k in ks:
            first_seen.setdefault(k, date_str)
        if idx == len(snaps) - 1 and len(snaps) >= 2:
            latest_new_keys = ks - prev_keys
        prev_keys = ks

    # 计算每个皮肤的排序分 = 日期整数 * 10000 + sort 编号
    skins_order: dict[str, int] = {}
    skins_date: dict[str, str] = {}
    ships_score: dict[str, int] = {}
    ships_date: dict[str, str] = {}
    recent_added: list[dict] = []
    seen_recent: set[tuple[str, str]] = set()

    for sk in skins:
        p = str(sk.get("painting") or sk.get("bundle") or "").strip().lower()
        if not p:
            continue
        sort_val = int(sk.get("sort") or 0)
        best_date = ""
        keys = _skin_match_keys(sk)
        for k in keys:
            d = first_seen.get(k)
            if d and (not best_date or d > best_date):
                best_date = d
        # 综合分数：官方 sort 与首次快照日期协同（日期优先，同批次按 sort 降序）
        d_num = _date_num(best_date)
        score = d_num * 10000 + sort_val if d_num else sort_val
        skins_order[p] = score
        if best_date:
            skins_date[p] = best_date

        ship_name = str(sk.get("ship") or "").strip()
        if ship_name:
            if score > ships_score.get(ship_name, -1):
                ships_score[ship_name] = score
            if best_date and best_date > ships_date.get(ship_name, ""):
                ships_date[ship_name] = best_date

        # 最新快照新增清单（仅主皮肤/动态条目，避免重复列出立绘碎片）
        is_latest = bool(latest_new_keys and any(k in latest_new_keys for k in keys[:2]))
        if not is_latest and latest_date and best_date == latest_date:
            is_latest = True
        if is_latest and sk.get("type") == "spine":
            tag = (ship_name, str(sk.get("name") or ""))
            if tag not in seen_recent:
                seen_recent.add(tag)
                recent_added.append({
                    "ship": ship_name,
                    "name": str(sk.get("name") or ""),
                    "painting": p,
                    "date": best_date or latest_date,
                    "sort": sort_val,
                })

    # 兜底：无皮肤匹配的船舶用 ships.json 自身 sort
    for sh in ships:
        nm = str(sh.get("name") or "").strip()
        if nm and nm not in ships_score:
            ships_score[nm] = int(sh.get("sort") or 0)

    recent_added.sort(key=lambda x: (x.get("date") or "", int(x.get("sort") or 0)), reverse=True)
    recent_added = recent_added[:24]

    payload = {
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "latest_version": latest_date,
        "snapshots_count": len(snaps),
        "skins_covered": len(skins_order),
        "ships_covered": len(ships_score),
        "skins_order": skins_order,
        "skins_date": skins_date,
        "ships_order": ships_score,
        "ships_date": ships_date,
        "recent_added": recent_added,
    }
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    print(
        f"[bd2 release_order] generated: skins={len(skins_order)}, ships={len(ships_score)}, "
        f"snapshots={len(snaps)}, latest={latest_date}, recent={len(recent_added)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
