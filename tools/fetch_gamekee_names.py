# -*- coding: utf-8 -*-
"""从 GameKee 棕色尘埃2 Wiki（gamekee.com/zsca2/role）拉取角色与服装简体中文名。

定位：仅作为「官方 CDN 目录」的中文命名补充源（读取失败时不阻断官方 CDN 更新）。
数据源：
  1. `https://www.gamekee.com/v1/bdRoster/query-role-list-json` → CDN 静态 JSON
  2. 回退 `https://www.gamekee.com/v1/bdRoster/query-role-list`
从每条皮肤的 `live2D` / `honor_live2d` 提取游戏官方资产 id（`charXXXXXX` /
`cutscene_charXXXXXX` / `illust_datingN`），与角色名 `ch["name"]`、服装名 `sk["name"]`
对应后输出至 `resources/metadata/gamekee_names.json`。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

import requests

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # noqa: BLE001
    pass

ROOT = Path(__file__).resolve().parents[1]
METADATA_DIR = ROOT / "resources" / "metadata"
CONFIG_PATH = ROOT / "resources" / "config.json"
OUT_PATH = METADATA_DIR / "gamekee_names.json"

GK_JSON_META_URL = "https://www.gamekee.com/v1/bdRoster/query-role-list-json"
GK_ROLE_LIST_URL = "https://www.gamekee.com/v1/bdRoster/query-role-list"

_HEADERS_API = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "game-alias": "zsca2",
    "Referer": "https://www.gamekee.com/zsca2/role",
}
_HEADERS_CDN = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://www.gamekee.com/",
}

_RE_CID = re.compile(r"(?:cutscene_)?char(\d{6})", re.I)
_RE_DATING = re.compile(r"illust_dating(\d+)", re.I)


def _proxies() -> dict | None:
    try:
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        p = (cfg.get("proxy") or "").strip()
        if p:
            return {"http": p, "https": p}
    except Exception:  # noqa: BLE001
        pass
    return None


def fetch_roster(proxies: dict | None = None) -> tuple[dict, str]:
    """拉取 GameKee 角色图鉴全量 JSON，返回 (data_dict, source_url)。"""
    # 1) 优先走 CDN 缓存 JSON（快、不占主站接口）
    try:
        meta_resp = requests.get(GK_JSON_META_URL, headers=_HEADERS_API, proxies=proxies, timeout=15)
        meta_resp.raise_for_status()
        jurl = (meta_resp.json().get("data") or {}).get("json_url") or ""
        if jurl:
            if jurl.startswith("//"):
                jurl = "https:" + jurl
            cdn_resp = requests.get(jurl, headers=_HEADERS_CDN, proxies=proxies, timeout=25)
            cdn_resp.raise_for_status()
            data = cdn_resp.json()
            if isinstance(data, dict) and data.get("role"):
                return data, jurl
    except Exception as e:  # noqa: BLE001
        print(f"[gamekee] CDN json 回退主接口: {e}")

    # 2) 回退动态接口
    resp = requests.get(GK_ROLE_LIST_URL, headers=_HEADERS_API, proxies=proxies, timeout=25)
    resp.raise_for_status()
    payload = resp.json()
    data = payload.get("data") or {}
    if not isinstance(data, dict) or not data.get("role"):
        raise RuntimeError(f"GameKee 返回结构异常: code={payload.get('code')} msg={payload.get('msg')}")
    return data, GK_ROLE_LIST_URL


def parse_roster(data: dict) -> dict:
    costumes: dict[str, dict] = {}
    dating: dict[str, dict] = {}

    for grp in data.get("role") or []:
        for ch in grp.get("children") or []:
            char_cn = (ch.get("name") or "").strip()
            if not char_cn:
                continue
            for sk in ch.get("skin") or []:
                skin_cn = (sk.get("name") or "").strip()
                if not skin_cn:
                    continue
                l2d = sk.get("live2D") or ""
                honor = sk.get("honor_live2d") or ""

                for cid in set(_RE_CID.findall(l2d)):
                    costumes[cid] = {
                        "char_cn": char_cn,
                        "name_cn": skin_cn,
                        "kind": "normal",
                    }
                for cid in set(_RE_CID.findall(honor)):
                    # 同 cid 若已在 normal 出现，不覆盖；honor_live2d 是挂在原皮下的尊爵/互动皮
                    if cid not in costumes:
                        costumes[cid] = {
                            "char_cn": char_cn,
                            "name_cn": f"{skin_cn} · 尊爵",
                            "base_name_cn": skin_cn,
                            "kind": "honor",
                        }

                for num in set(_RE_DATING.findall(l2d)) | set(_RE_DATING.findall(honor)):
                    dating[f"illust_dating{num}"] = {
                        "char_cn": char_cn,
                        "name_cn": skin_cn,
                    }

    return {
        "costumes": costumes,
        "dating": dating,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=str(OUT_PATH), help="输出 JSON 路径")
    args = ap.parse_args()

    t0 = time.time()
    proxies = _proxies()
    raw, src_url = fetch_roster(proxies=proxies)
    parsed = parse_roster(raw)
    out = {
        "source": "https://www.gamekee.com/zsca2/role",
        "data_url": src_url,
        "fetched_at": int(time.time()),
        "costumes": parsed["costumes"],
        "dating": parsed["dating"],
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(out_path.name + ".tmp")
    tmp.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(out_path)

    print(
        f"[gamekee] 拉取成功: costumes={len(parsed['costumes'])} "
        f"(honor={sum(1 for v in parsed['costumes'].values() if v.get('kind') == 'honor')}), "
        f"dating={len(parsed['dating'])}, elapsed={time.time() - t0:.2f}s"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
