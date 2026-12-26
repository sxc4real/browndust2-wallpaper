# -*- coding: utf-8 -*-
"""Build BD2 character & costume metadata from the official CDN asset catalog.

Primary truth source:
  - Latest official CDN catalog TSV (`resources/metadata/bd2_catalog_{HD|SD}_*.tsv`),
    synced via `tools/sync_bd2_catalog.py`.

Local name dictionary (no external network / research dump dependency):
  - Existing `resources/metadata/characters.json` preserves known Chinese/English names,
    dating associations (`illust_datingN`), and `_c` variants.
  - Optional local `bd2db_names.json` cache (if present on disk) is applied passively.
  - Any new `charXXXXXX` costume discovered in the official CDN catalog automatically
    inherits its character name via `id[:4]` if an existing costume of that character
    is known, or gets a clean standalone entry (`新角色 {id[:4]}` / `新服装 {id}`).

Outputs under resources/metadata/:
  - characters.json  one entry per costume id with asset capability flags
  - ships.json       per-character aggregation (grouped by char name, deduped)
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # noqa: BLE001
    pass

ROOT = Path(__file__).resolve().parents[1]
METADATA_DIR = ROOT / "resources" / "metadata"
CONFIG_PATH = ROOT / "resources" / "config.json"

GAMEKEE_JSON = METADATA_DIR / "gamekee_names.json"  # fetch_gamekee_names.py 产物
NAMES_JSON = METADATA_DIR / "bd2db_names.json"  # 可选历史本地缓存
SORT_FALLBACK = 9999  # 图鉴序号缺失时排在最后

# 历史表里的小游戏/活动资产 id（非角色），与 NPC 一并剔除
_NON_CHARACTER_IDS = {"minigame1"}


def _preferred_quality() -> str:
    try:
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        q = (cfg.get("bd2_quality") or "HD").strip().upper()
        if q in ("HD", "SD"):
            return q
    except Exception:  # noqa: BLE001
        pass
    return "HD"


def resolve_assets_tsv(cli_value: str | None) -> Path:
    """资产目录优先级：CLI 参数 > 当前清晰度最新 CDN catalog 缓存 > 任意本地 catalog 缓存。"""
    if cli_value:
        return Path(cli_value)
    q = _preferred_quality()
    cached = sorted(
        METADATA_DIR.glob(f"bd2_catalog_{q}_*.tsv"),
        key=lambda p: (p.stat().st_mtime, p.name),
    )
    if not cached:
        cached = sorted(
            METADATA_DIR.glob("bd2_catalog_*_*.tsv"),
            key=lambda p: (p.stat().st_mtime, p.name),
        )
    if cached:
        return cached[-1]
    raise FileNotFoundError(
        f"未找到官方 CDN 资源目录缓存（{METADATA_DIR / f'bd2_catalog_{q}_*.tsv'}），"
        "请先运行 tools/sync_bd2_catalog.py"
    )


def is_npc_entry(uid: str, meta: dict) -> bool:
    """标记非可玩条目：小游戏资产 id，或 charName 含 '(Npc)'（不区分大小写）。"""
    if uid in _NON_CHARACTER_IDS:
        return True
    name = (meta or {}).get("charName") or ""
    return bool(re.search(r"\(\s*npc\s*\)", name, re.IGNORECASE))


# --- asset-key patterns (all applied to lower-cased keys) -------------------

# 新版目录（2026-11+）：CutScenes/Character/Char003892/Illust/(Censorship/)illust_char003892_190.prefab
# 旧版目录：UI/Prefabs/Spine/IllustSpine/(Censorship/)illust_char003892_190.prefab
_RE_SPINE_PREFAB = re.compile(
    r"^(?:cutscenes/character/char\d+/illust/|ui/prefabs/spine/illustspine/)"
    r"(?:censorship/)?illust_char(\d+)_(\d+)\.prefab$"
)
# 主立绘骨架事实来源（兼容 CutScenes/Character/CharXXXXXX/SkeletonData/charXXXXXX/ 与旧版 SkeletonData/charXXXXXX/）
_RE_SPINE_SKEL = re.compile(r"(?:^|/)skeletondata/char(\d+)/")
# 静态立绘：Illust_1/illust_char003892_190.png
_RE_STATIC = re.compile(r"^illust_1/illust_char(\d+)_(\d+)\.png$")
# Ultimate 演出骨架（兼容 CutScenes/Character/CharXXXXXX/SkeletonData/cutscene_charXXXXXX/ 与旧版）
_RE_CUTSCENE = re.compile(r"(?:^|/)skeletondata/cutscene_char(\d+)/")
# 互动语音包：BundleInteractionVoice/Interaction_Char003892.bytes
_RE_VOICE = re.compile(r"interaction_char(\w+)\.bytes")
# 约会立绘（兼容 prefab 与 SkeletonData）
_RE_DATING_PREFAB = re.compile(r"^char/datingillust/(?:censorship/)?illust_dating(\d+)\.prefab$")
_RE_DATING_SKEL = re.compile(r"(?:^|/)skeletondata/illust_dating(\d+)(?:_\d+)?/")


class AssetIndex:
    """Precomputed indexes over the official CDN asset catalog."""

    def __init__(self) -> None:
        self.spine: dict[str, tuple[int, str]] = {}  # id -> (图鉴序号, original prefab key)
        self.spine_skel: set[str] = set()  # id with downloadable SkeletonData/charXXXXXX/
        self.static: dict[str, tuple[int, str]] = {}  # id -> (max number, original key)
        self.cutscene: set[str] = set()
        self.voice: set[str] = set()
        self.dating: set[str] = set()  # "illust_datingN" present in catalog
        self.special: list[tuple[str, str]] = []  # (low key, original key) under IllustSpecial/
        self._special_seen: set[str] = set()


def index_assets(tsv_path: Path) -> AssetIndex:
    idx = AssetIndex()
    with open(tsv_path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if not line or line == "\n":
                continue
            key = line.split("\t", 1)[0]
            low = key.lower()

            m = _RE_SPINE_PREFAB.match(low)
            if m:
                uid, num = m.group(1), int(m.group(2))
                cur = idx.spine.get(uid)
                if cur is None or num > cur[0] or (
                    num == cur[0] and "/censorship/" not in low and "/censorship/" in cur[1].lower()
                ):
                    idx.spine[uid] = (num, key)
                continue

            m = _RE_SPINE_SKEL.search(low)
            if m:
                idx.spine_skel.add(m.group(1))
                continue

            m = _RE_STATIC.match(low)
            if m:
                uid, num = m.group(1), int(m.group(2))
                cur = idx.static.get(uid)
                if cur is None or num > cur[0]:
                    idx.static[uid] = (num, key)
                continue

            m = _RE_CUTSCENE.search(low)
            if m:
                idx.cutscene.add(m.group(1))
                continue

            if low.startswith("ui/prefabs/spine/illustspecial/"):
                if low not in idx._special_seen:
                    idx._special_seen.add(low)
                    idx.special.append((low, key))
                continue

            m = _RE_VOICE.search(low)
            if m:
                idx.voice.add(m.group(1))
                continue

            m = _RE_DATING_PREFAB.match(low) or _RE_DATING_SKEL.search(low)
            if m:
                idx.dating.add(f"illust_dating{m.group(1)}")
    return idx


def load_character_list(ts_path: Path) -> dict:
    """Optional offline override parser for legacy character_list.ts."""
    text = ts_path.read_text(encoding="utf-8-sig")
    head_marker = "export default"
    if head_marker in text:
        text = text.split(head_marker, 1)[1]
    trailer_marker = " as {"
    if trailer_marker in text:
        text = text.split(trailer_marker, 1)[0]
    return json.loads(text)


def load_local_seed() -> dict:
    """从本地已有 `characters.json` 读取已知角色/服装名与约会绑定作为底表。

    不依赖任何外部网站或开发机路径；首次全新空库无 characters.json 时返回 {}，
    全部资产由官方 CDN catalog 直接生成条目。
    """
    meta: dict = {}
    try:
        data = json.loads((METADATA_DIR / "characters.json").read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return meta
    for e in data:
        uid = str(e.get("id") or "").strip()
        if not uid or not re.fullmatch(r"\d{6}(?:_c)?", uid):
            continue
        char_name = (e.get("char") or "").strip() or "Unknown"
        costume_name = (e.get("costume") or "").strip() or "Unknown"
        if char_name == "Unknown":
            char_name = f"未知角色 {uid}"
        if costume_name == "Unknown":
            costume_name = f"未知服装 {uid}"
        rec = {
            "charName": char_name,
            "costumeName": costume_name,
            "char_en": (e.get("char_en") or "").strip() or None,
            "costume_en": (e.get("costume_en") or "").strip() or None,
            "spine": e.get("spine") or "",
            "dating": e.get("dating") or "",
            "cutscene": e.get("cutscene") or "",
        }
        if uid.endswith("_c"):
            rec["icon"] = uid[:-2]
        meta[uid] = rec
    return meta


def pick_special_prefab(uid: str, special: list[tuple[str, str]]) -> str:
    """Pick the best IllustSpecial key containing this char id."""
    cands = [(low, orig) for low, orig in special if uid in low]
    if not cands:
        return ""

    def rank(item):
        lowkey, _ = item
        basename = lowkey.rsplit("/", 1)[1]
        return (
            0 if lowkey.endswith(".prefab") else 1,
            1 if "/censorship/" in lowkey else 0,
            len(basename),
        )

    return min(cands, key=rank)[1]


def asset_uid(uid: str, meta: dict | None) -> str:
    """Resolve the asset-side id: censored variants (_c) share the base costume's assets."""
    if uid.endswith("_c"):
        icon = (meta or {}).get("icon")
        if icon:
            return icon
        return uid[:-2]
    return uid


def _has_cjk(text: str | None) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))


def _is_placeholder_char(name: str | None) -> bool:
    s = (name or "").strip()
    return (
        not s
        or s == "Unknown"
        or s.startswith("未知角色")
        or s.startswith("新角色")
        or s.startswith("Char ")
    )


def _is_placeholder_costume(name: str | None) -> bool:
    s = (name or "").strip()
    return (
        not s
        or s == "Unknown"
        or s.startswith("未知服装")
        or s.startswith("新服装")
        or s.startswith("Costume ")
    )


def build_prefix4_map(seed: dict) -> dict[str, tuple[str, str]]:
    """从已知 6 位服装 id 建立 4 位角色前缀映射（id[:4] -> (char, char_en)）。

    BD2 服装 id 前 4 位唯一标识角色（如 0012xx = 莉亚特里斯、0672xx = 贝那卡），
    官方更新同一个角色的新服装时可自动归组到该角色名与头像下。
    """
    out: dict[str, tuple[str, str]] = {}
    for uid, meta in seed.items():
        if not re.fullmatch(r"\d{6}", uid):
            continue
        if is_npc_entry(uid, meta):
            continue
        cname = (meta.get("charName") or "").strip()
        cen = (meta.get("char_en") or "").strip()
        if _is_placeholder_char(cname):
            continue
        out.setdefault(uid[:4], (cname, cen or cname))
    return out


# 官方 CDN 的 dating prefab / VP 资产不含所属 charXXXXXX，GameKee 也未必列出
# illust_datingN；实测确认的归属在此登记，确保每次重建元数据都能稳定绑定。
KNOWN_DATING_OVERRIDES = {
    "067902": "illust_dating22",  # 阿奇拉 · 被封印的欲望
    "067592": "illust_dating23",  # 卢班希亚 · 印鉴掠夺者 · 尊爵（圣诞尊爵，atlas 含 Santa_suit/big_candy）
    "061103": "illust_dating24",  # 艾尼尔 · 夜色流影兔女郎（atlas 含 rabbit_ear/twin_tail）
}


def build_entry(uid: str, meta: dict, assets: AssetIndex) -> dict:
    base = asset_uid(uid, meta).zfill(6)
    spine = assets.spine.get(base)
    static = assets.static.get(base)
    has_cutscene = base in assets.cutscene

    dating = meta.get("dating") or KNOWN_DATING_OVERRIDES.get(uid) or ""
    if dating:
        m = re.fullmatch(r"illust_dating(\d+)", dating)
        if not m or f"illust_dating{m.group(1)}" not in assets.dating:
            dating = ""

    char_name = (meta.get("charName") or "").strip() or "Unknown"
    costume_name = (meta.get("costumeName") or "").strip() or "Unknown"
    if char_name == "Unknown":
        char_name = f"未知角色 {base}"
    if costume_name == "Unknown":
        costume_name = f"未知服装 {base}"

    entry = {
        "id": uid,
        "char": char_name,
        "costume": costume_name,
        "spine": meta.get("spine") or f"char{base}",
        "dating": dating,
        "cutscene": f"cutscene_char{base}" if has_cutscene else (meta.get("cutscene") or ""),
        "special": "",
        "special_prefab": pick_special_prefab(base, assets.special),
        "voice": base in assets.voice,
        "static": static[1] if static else "",
        "sort": spine[0] if spine else SORT_FALLBACK,
    }
    if meta.get("char_en"):
        entry["char_en"] = meta["char_en"]
    if meta.get("costume_en"):
        entry["costume_en"] = meta["costume_en"]
    return entry


def build_new_entry(uid: str, assets: AssetIndex, prefix4_map: dict[str, tuple[str, str]]) -> dict:
    """由官方 CDN catalog 新发现的服装 id 生成图鉴条目。

    同角色新服装（uid[:4] 命中已有角色）自动归入该角色；全新角色按 id[:4] 独立建组。
    """
    spine = assets.spine.get(uid)
    static = assets.static.get(uid)
    inherited = prefix4_map.get(uid[:4])
    if inherited:
        char_name, char_en = inherited
    else:
        char_name = f"新角色 {uid[:4]}"
        char_en = f"Char {uid[:4]}"
    return {
        "id": uid,
        "char": char_name,
        "costume": f"新服装 {uid}",
        "char_en": char_en,
        "costume_en": f"Costume {uid}",
        "spine": f"char{uid}",
        "dating": "",
        "cutscene": f"cutscene_char{uid}" if uid in assets.cutscene else "",
        "special": "",
        "special_prefab": pick_special_prefab(uid, assets.special),
        "voice": uid in assets.voice,
        "static": static[1] if static else "",
        "sort": spine[0] if spine else SORT_FALLBACK,
    }


def build_ships(entries: list[dict], unlinked_datings: list[str] | None = None) -> list[dict]:
    groups: dict[str, list[dict]] = {}
    for e in entries:
        groups.setdefault(e["char"], []).append(e)
    ships = []
    for name, members in groups.items():
        costumes = sorted(m["id"] for m in members)
        en = next((m.get("char_en") for m in members if m.get("char_en")), "")
        ships.append({"name": name, "en": en, "costumes": costumes,
                      "sort": min(m["sort"] for m in members)})
    for d in unlinked_datings or []:
        m = re.fullmatch(r"illust_dating(\d+)", d)
        num = int(m.group(1)) if m else 0
        ships.append({
            "name": f"约会立绘 {num or d}",
            "en": d,
            "costumes": [d],
            "sort": 9900 + num,
        })
    ships.sort(key=lambda s: (s["sort"], s["name"]))
    return ships


def load_cn_names() -> tuple[dict, dict]:
    """合并 GameKee 简体中文名与可选历史本地缓存（不联网）。

    返回 `(costumes_by_id, dating_by_id)`。GameKee 数据优先（覆盖最新角色/服装）；
    本地历史缓存仅作缺失兜底。
    """
    merged: dict[str, dict] = {}
    dating: dict[str, dict] = {}

    try:
        old_data = json.loads(NAMES_JSON.read_text(encoding="utf-8"))
        for k, v in (old_data.get("costumes") or {}).items():
            if isinstance(k, str) and isinstance(v, dict):
                merged[k] = {**v, "kind": v.get("kind") or "normal"}
    except Exception:  # noqa: BLE001
        pass

    try:
        gk_data = json.loads(GAMEKEE_JSON.read_text(encoding="utf-8"))
        for k, v in (gk_data.get("costumes") or {}).items():
            if not (isinstance(k, str) and isinstance(v, dict)):
                continue
            prev = merged.get(k) or {}
            # normal 记录优先；若 GameKee 是 honor 且本地缓存已有具体名称，保留具体名称字段以便兜底
            if v.get("kind") == "honor" and prev.get("name_cn"):
                merged[k] = {**prev, "char_cn": v.get("char_cn") or prev.get("char_cn")}
            else:
                merged[k] = {**prev, **v}
        for k, v in (gk_data.get("dating") or {}).items():
            if isinstance(k, str) and isinstance(v, dict):
                dating[k.lower()] = v
    except Exception:  # noqa: BLE001
        pass

    return merged, dating


def apply_cn_names(entries: list[dict], cn_by_id: dict) -> tuple[int, int]:
    """按 6 位服装 id 叠加简体中文名（GameKee + 本地缓存），返回（角色改名数, 皮肤改名数）。

    规则：
    - 已有简体中文名的角色/皮肤保持稳定，不被覆盖；
    - 英文占位或新发现编号（`新角色 xxxx` / `新服装 xxxxxx` / 英文名）自动升级为中文名；
    - `kind == "honor"`（尊爵/互动关联皮）仅填充占位名，不覆盖已有独立副标题；
    - 同角色 4 位前缀（`id[:4]`）自动联动：同一批新角色有任一服装拿到中文角色名时，
      同角色其他服装一并归入该角色名。
    """
    en_votes: dict[str, str] = {}
    p4_votes: dict[str, str] = {}
    for e in entries:
        rec = cn_by_id.get(e["id"])
        if not rec:
            continue
        cn = (rec.get("char_cn") or "").strip()
        if not cn:
            continue
        key_en = (e.get("char_en") or e["char"] or "").strip()
        if not _is_placeholder_char(key_en):
            en_votes.setdefault(key_en, cn)
        if re.fullmatch(r"\d{6}", e["id"]):
            p4_votes.setdefault(e["id"][:4], cn)

    char_n = skin_n = 0
    for e in entries:
        if not e.get("char_en"):
            e["char_en"] = e["char"]
        if not e.get("costume_en"):
            e["costume_en"] = e["costume"]
        rec = cn_by_id.get(e["id"])
        if not rec and e["id"].endswith("_c"):
            rec = cn_by_id.get(e["id"][:-2])
        rec = rec or {}
        rec_char = (rec.get("char_cn") or "").strip()
        rec_cost = (rec.get("name_cn") or "").strip()
        if rec_cost and e["id"].endswith("_c") and "和谐" not in rec_cost:
            rec_cost = f"{rec_cost}（和谐版）"

        # 角色名：只更新占位符或非中文名
        if _is_placeholder_char(e["char"]) or not _has_cjk(e["char"]):
            cand_char = (
                rec_char
                or en_votes.get(e["char_en"], "").strip()
                or (p4_votes.get(e["id"][:4], "").strip() if re.fullmatch(r"\d{6}", e["id"]) else "")
            )
            if cand_char and cand_char != e["char"]:
                e["char"] = cand_char
                char_n += 1

        # 服装名：占位符或无中文名时用中文名（含 GameKee 的 `原皮 · 尊爵`，保留 costume_en）；
        # 已有中文名的条目不会被覆盖。
        if rec_cost and rec_cost != e["costume"]:
            if _is_placeholder_costume(e["costume"]) or not _has_cjk(e["costume"]):
                e["costume"] = rec_cost
                skin_n += 1

        if (rec.get("char_en") or "").strip() and _is_placeholder_char(e.get("char_en")):
            e["char_en"] = rec["char_en"].strip()
        if (rec.get("name_en") or "").strip() and _is_placeholder_costume(e.get("costume_en")):
            e["costume_en"] = rec["name_en"].strip()

    return char_n, skin_n


def apply_gamekee_dating(entries: list[dict], dating_by_id: dict, available_dating: set[str]) -> int:
    """为官方 CDN 新出现但尚未绑定的 `illust_datingN`，尝试按 GameKee 角色+服装名自动绑定。"""
    linked = {e["dating"].lower() for e in entries if e.get("dating")}
    unlinked = [d for d in sorted(available_dating) if d.lower() not in linked]
    if not unlinked or not dating_by_id:
        return 0
    bound = 0
    for d in unlinked:
        info = dating_by_id.get(d.lower()) or {}
        c_cn = (info.get("char_cn") or "").strip()
        s_cn = (info.get("name_cn") or "").strip()
        if not c_cn:
            continue
        target = next(
            (e for e in entries if e.get("char") == c_cn and e.get("costume") == s_cn and not e.get("dating")),
            None,
        )
        if target is None and s_cn:
            target = next(
                (e for e in entries if e.get("char") == c_cn and s_cn in (e.get("costume") or "") and not e.get("dating")),
                None,
            )
        if target is not None:
            target["dating"] = d
            bound += 1
    return bound


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2)
    path.write_text(text + "\n", encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--character-list", default=None, help="可选：本地 character_list.ts 覆盖路径")
    ap.add_argument("--assets", default=None, help="assets/catalog TSV（缺省自动选最新官方 CDN 缓存）")
    args = ap.parse_args()
    assets_path = resolve_assets_tsv(args.assets)

    t0 = time.time()
    source_desc = "local characters.json seed"
    if args.character_list:
        char_list_path = Path(args.character_list)
        if not char_list_path.exists():
            raise FileNotFoundError(f"指定的 character_list 不存在: {char_list_path}")
        char_list = load_character_list(char_list_path)
        source_desc = f"override {char_list_path.name}"
    else:
        char_list = load_local_seed()

    assets = index_assets(assets_path)
    prefix4_map = build_prefix4_map(char_list)

    entries = []
    known_ids = set(char_list)
    skipped_npc = 0
    for uid, meta in char_list.items():
        if is_npc_entry(uid, meta):
            skipped_npc += 1
            continue
        entries.append(build_entry(uid, meta, assets))

    # 新服装/新角色以官方 CDN 实际拥有可下载主立绘骨架（SkeletonData/charXXXXXX/）为准
    new_ids = sorted(assets.spine_skel - known_ids)
    for uid in new_ids:
        entries.append(build_new_entry(uid, assets, prefix4_map))

    cn_by_id, dating_by_id = load_cn_names()
    char_n, skin_n = apply_cn_names(entries, cn_by_id)
    dating_n = apply_gamekee_dating(entries, dating_by_id, assets.dating)

    linked_datings = {e["dating"].lower() for e in entries if e.get("dating")}
    unlinked_datings = sorted(
        (d for d in assets.dating if d.lower() not in linked_datings),
        key=lambda d: int(d.replace("illust_dating", "")),
    )

    ships = build_ships(entries, unlinked_datings=unlinked_datings)

    write_json(METADATA_DIR / "characters.json", entries)
    write_json(METADATA_DIR / "ships.json", ships)

    def count(pred):
        return sum(1 for e in entries if pred(e))

    print("=" * 60)
    print("BD2 metadata build report (official CDN catalog)")
    print("=" * 60)
    print(f"seed source    : {source_desc}")
    print(f"assets.tsv     : {assets_path.name}")
    print(f"cn_names cache : {len(cn_by_id)} 条（角色改名 {char_n} / 皮肤改名 {skin_n} / 约会绑定 +{dating_n}）")
    print(f"elapsed        : {time.time() - t0:.2f}s")
    print("-" * 60)
    print(f"characters.json: {len(entries)} entries "
          f"({len(char_list) - skipped_npc} seeded + {len(new_ids)} auto-discovered)")
    print(f"  with spine   : {count(lambda e: e['sort'] != SORT_FALLBACK)}")
    print(f"  with dating  : {count(lambda e: bool(e['dating']))}")
    print(f"  unlinked dat.: {len(unlinked_datings)}")
    print(f"  with cutscene: {count(lambda e: bool(e['cutscene']))}")
    print(f"  with voice   : {count(lambda e: e['voice'])}")
    print(f"  with static  : {count(lambda e: bool(e['static']))}")
    print(f"ships.json     : {len(ships)} characters")
    print("-" * 60)
    if new_ids:
        print(f"New CDN costume ids ({len(new_ids)}): {', '.join(new_ids)}")
    else:
        print("New CDN costume ids: 0")
    print("=" * 60)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
