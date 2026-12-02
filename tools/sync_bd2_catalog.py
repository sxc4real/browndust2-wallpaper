# -*- coding: utf-8 -*-
"""同步 BD2 国际服官方 CDN 资源目录与官方角色头像（不依赖第三方图鉴）。

工作流：
1. 默认模式（catalog）：连接 BD2 官方 `MaintenanceInfo` 接口获取最新资源版本号，
   拉取并解析官方 `catalog_alpha.json` 为 `bd2_catalog_{quality}_{version}.tsv` 与
   `bd2_bundles_{quality}_{version}.tsv`（已存在同版本缓存时秒跳过）。
2. `--avatars` 模式：扫描 `ships.json` 与 `avatars.json`，只对缺失本地头像的角色
   从官方 CDN `CharIcon_1` bundle 下载并提取 `icon_charXXXXXX_*`（128x128 转为白底 JPG）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # noqa: BLE001
    pass

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from plugins.sources.cdn import CdnSource  # noqa: E402

METADATA_DIR = ROOT / "resources" / "metadata"
AVATAR_DIR = ROOT / "resources" / "avatars"
BUNDLES_DIR = ROOT / "resources" / "bundles"
CONFIG_PATH = ROOT / "resources" / "config.json"


def _load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def _make_cdn() -> tuple[CdnSource, str]:
    cfg = _load_config()
    cdn = CdnSource()
    cdn.cache_dir = METADATA_DIR
    proxy = (cfg.get("proxy") or "").strip()
    if proxy:
        cdn.proxy = proxy
    quality = (cfg.get("bd2_quality") or "HD").strip().upper()
    if quality not in ("HD", "SD"):
        quality = "HD"
    return cdn, quality


def _safe_filename(name: str) -> str:
    s = unicodedata.normalize("NFKC", name or "")
    return re.sub(r'[\\/:*?"<>|\s]+', "", s).strip(".")


def _rgba_to_jpg(img, dest: Path) -> None:
    if img.mode in ("RGBA", "LA", "P"):
        from PIL import Image

        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[-1])
        out = bg
    else:
        out = img.convert("RGB")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".tmp")
    out.save(tmp, format="JPEG", quality=90)
    tmp.replace(dest)


def sync_catalog(quality_override: str | None = None) -> int:
    cdn, quality = _make_cdn()
    if quality_override:
        quality = quality_override
    info = cdn.handshake(client="GLOBAL", quality=quality)
    assets_tsv = cdn.catalog_csv(info)
    bundles_tsv = cdn.bundles_tsv(info)
    print(f"[cdn] version={info.version} quality={info.quality}")
    print(f"[cdn] assets_tsv={assets_tsv.name}")
    print(f"[cdn] bundles_tsv={bundles_tsv.name}")
    return 0


def sync_avatars(force: bool = False) -> int:
    ships_path = METADATA_DIR / "ships.json"
    avatars_path = METADATA_DIR / "avatars.json"
    if not ships_path.exists():
        print("[avatars] ships.json 不存在，跳过")
        return 0
    ships = json.loads(ships_path.read_text(encoding="utf-8"))
    try:
        mapping: dict[str, str] = json.loads(avatars_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        mapping = {}

    missing: list[tuple[str, str, list[str]]] = []
    for ship in ships:
        name = (ship.get("name") or "").strip()
        if not name:
            continue
        cur_stem = mapping.get(name)
        if not force and cur_stem and (AVATAR_DIR / f"{cur_stem}.jpg").exists():
            continue
        fname = _safe_filename(name)
        if not fname:
            continue
        # 同名但磁盘已有同名头像文件时直接补回映射（避免重复下载）
        if not force and (AVATAR_DIR / f"{fname}.jpg").exists():
            mapping[name] = fname
            continue
        cids = [str(c) for c in (ship.get("costumes") or []) if re.fullmatch(r"\d{6}", str(c))]
        if cids:
            missing.append((name, fname, sorted(cids)))

    ship_names = {(s.get("name") or "").strip() for s in ships if (s.get("name") or "").strip()}
    # 清理已更名角色的过期键（保留仍在 ships.json 中的角色映射）
    mapping = {k: v for k, v in mapping.items() if k in ship_names}

    if not missing:
        avatars_path.write_text(json.dumps(mapping, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[avatars] 全部 {len(ships)} 名角色头像完整，无需同步")
        return 0

    cdn, quality = _make_cdn()
    info = cdn.handshake(client="GLOBAL", quality=quality)
    cdn.catalog_csv(info)

    # 解析每个缺失角色对应的 CharIcon_1 asset prefix & 所在 bundle
    pats = [
        re.compile(rf"^CharIcon_1/icon_char{re.escape(cid)}_", re.I)
        for _n, _fn, cids in missing
        for cid in cids
    ]
    bundles = cdn.resolve_bundles(info, pats)
    if not bundles:
        print(f"[avatars] CDN 目录未匹配到 {len(missing)} 名缺失角色的 CharIcon_1 资源")
        return 0

    import UnityPy

    UnityPy.config.FALLBACK_UNITY_VERSION = "2022.3.22f1"

    extracted_by_cid: dict[str, object] = {}
    needed_cids = {cid for _n, _fn, cids in missing for cid in cids}
    re_tex = re.compile(r"^icon_char(\d+)_", re.I)

    for bkey, size in bundles.items():
        dest = BUNDLES_DIR / bkey
        if not cdn.download_asset(info, bkey, dest, size):
            print(f"[avatars] 下载失败: {bkey}")
            continue
        env = UnityPy.load(str(dest))
        for obj in env.objects:
            if obj.type.name != "Texture2D":
                continue
            try:
                data = obj.read()
                m = re_tex.match(data.m_Name or "")
                if not m:
                    continue
                cid = m.group(1)
                if cid in needed_cids and cid not in extracted_by_cid:
                    extracted_by_cid[cid] = data.image
            except Exception:  # noqa: BLE001
                continue

    added = 0
    for name, fname, cids in missing:
        img = None
        for cid in cids:
            if cid in extracted_by_cid:
                img = extracted_by_cid[cid]
                break
        if img is None:
            continue
        dest = AVATAR_DIR / f"{fname}.jpg"
        _rgba_to_jpg(img, dest)
        mapping[name] = fname
        added += 1

    ship_names = {(s.get("name") or "").strip() for s in ships if (s.get("name") or "").strip()}
    mapping = {k: v for k, v in mapping.items() if k in ship_names}
    avatars_path.write_text(json.dumps(mapping, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[avatars] 新增/更新 {added} 个官方头像（总计映射 {len(mapping)} 个角色）")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--avatars", action="store_true", help="仅同步缺失的官方 CDN 角色头像")
    ap.add_argument("--force", action="store_true", help="强制重新提取头像")
    ap.add_argument("--quality", choices=("HD", "SD"), default=None, help="覆盖资源清晰度")
    args = ap.parse_args()
    if args.avatars:
        return sync_avatars(force=args.force)
    return sync_catalog(quality_override=args.quality)


if __name__ == "__main__":
    raise SystemExit(main())
