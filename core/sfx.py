"""BD2 互动动作音效（SFX）：Official CDN Visual_Interaction_SFX → vgmstream 批量解码与导出。

链路（2026 实测）：
  CDN 共享音效包 common-sound_assets_sound/visual_interaction_sfx.bytes*.bundle (51MB)
  → UnityPy 提取 TextAsset 'Visual_Interaction_SFX'（FMOD .bank + 内嵌 FSB5，含 506 条音效）
  → 定位 FSB5 魔数切片 → vgmstream-cli (-s 1 -S 0 -o ?n.wav) 一次批量解为 resources/sfx/{name}.wav
  → 按通用材质/物理分类（丝袜衣物摩擦 cloth_soft/cloth_short/cloth_long、皮革、皮肤、拍打、电击、水花）
    及可选角色前缀 {CharXXXXXX}_* 分发给预览端与导出壁纸。
"""

from __future__ import annotations

import importlib.util
import re
import shutil
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUNDLES_DIR = ROOT / "resources" / "bundles"
SFX_DIR = ROOT / "resources" / "sfx"

SFX_BUNDLE_PATTERN = re.compile(r"^common-sound_assets_sound/visual_interaction_sfx\.bytes", re.I)

_DECODE_LOCK = threading.Lock()
_PROBE_MOD = None

# 通用 Foley 分类规则（覆盖全角色含未来新角色；仅挑选轻量化高频常用动作音效进导出池）
_CATEGORY_PATTERNS: dict[str, tuple[re.Pattern[str], ...]] = {
    "cloth_soft": (
        re.compile(r"^ClothMovement_Short_Soft_\d+$", re.I),
        re.compile(r"^Cloth_Soft_Short_\d+$", re.I),
        re.compile(r"^Common_Cloth_Move_Soft_\d+$", re.I),
    ),
    "cloth_short": (
        re.compile(r"^ClothMovement_Short_Small_\d+$", re.I),
        re.compile(r"^Cloth_Soft_Foley_\d+$", re.I),
        re.compile(r"^Common_Cloth_Move_\d+$", re.I),
    ),
    "cloth_long": (
        re.compile(r"^ClothMovement_Long_Small_\d+$", re.I),
        re.compile(r"^ClothMovement_Long_Large_\d+$", re.I),
        re.compile(r"^Cinematic_Cloth_Move_\d+$", re.I),
    ),
    "cloth_rip": (
        re.compile(r"^Cloth_Rip_(?:Short|Medium|Long)_\d+$", re.I),
        re.compile(r"^RipFabric_\d+$", re.I),
    ),
    "leather": (
        re.compile(r"^Leather_Creak_Short_\d+$", re.I),
        re.compile(r"^Leatehr_Jacket_Creak_Slow_\d+$", re.I),
    ),
    "skin_rub": (
        re.compile(r"^Rub_Skin_\d+$", re.I),
        re.compile(r"^Breath_\d+$", re.I),
        re.compile(r"^Kiss_\d+$", re.I),
    ),
    "slap": (
        re.compile(r"^Slap_(?:Small|Mid)_\d+$", re.I),
    ),
    "wobble": (
        re.compile(r"^Wobble_Short_\d+$", re.I),
        re.compile(r"^Cartoon_Wobble_\d+$", re.I),
    ),
    "electric": (
        re.compile(r"^Electric_Spark_\d+$", re.I),
        re.compile(r"^Vibrate_\d+$", re.I),
        re.compile(r"^Cinematic_Electric_\d+$", re.I),
    ),
    "swish": (
        re.compile(r"^Swish_Small_\d+$", re.I),
        re.compile(r"^Small_Whoosh_\d+$", re.I),
    ),
    "water": (
        re.compile(r"^Water_Drip_\d+$", re.I),
        re.compile(r"^Cinematic_Splash_Water_\d+$", re.I),
        re.compile(r"^Cinematic_Water_Splash_\d+$", re.I),
    ),
}


def _probe_module():
    global _PROBE_MOD
    if _PROBE_MOD is None:
        path = ROOT / "tools" / "probe_bd2_voice.py"
        spec = importlib.util.spec_from_file_location("_bd2_probe_sfx", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _PROBE_MOD = mod
    return _PROBE_MOD


def find_cached_bundle() -> Path | None:
    if not BUNDLES_DIR.is_dir():
        return None
    for p in sorted(BUNDLES_DIR.glob("visual_interaction_sfx*.bundle")):
        if p.is_file() and p.stat().st_size > 1_000_000:
            return p
    return None


def ensure_bundle(cdn=None, info=None, cancel_event=None, emit=None) -> Path | None:
    cached = find_cached_bundle()
    if cached is not None:
        return cached
    if cdn is None or info is None:
        return None
    resolved = cdn.resolve_bundles(info, [SFX_BUNDLE_PATTERN])
    if not resolved:
        return None
    bkey, bsize = next(iter(resolved.items()))
    dest = BUNDLES_DIR / Path(bkey).name
    if emit:
        emit("正在下载动作音效库", detail="visual_interaction_sfx")
    if cdn.download_asset(info, bkey, dest, bsize, cancel_event=cancel_event):
        return dest
    return None


def sfx_cues() -> list[str]:
    if not SFX_DIR.is_dir():
        return []
    return sorted(f.stem for f in SFX_DIR.glob("*.wav"))


def ensure_decoded(cdn=None, info=None, cancel_event=None, emit=None) -> bool:
    """将 Visual_Interaction_SFX bundle 批量解码到 resources/sfx/（幂等）。"""
    marker = SFX_DIR / ".done"
    if marker.exists() and sfx_cues():
        return True
    with _DECODE_LOCK:
        if marker.exists() and sfx_cues():
            return True
        bundle = ensure_bundle(cdn=cdn, info=info, cancel_event=cancel_event, emit=emit)
        if bundle is None:
            return False
        if emit:
            emit("正在解码动作音效", detail="visual_interaction_sfx")
        try:
            import UnityPy  # noqa: PLC0415

            UnityPy.config.FALLBACK_UNITY_VERSION = "2022.3.22f1"
            env = UnityPy.load(str(bundle))
            raw_bytes = None
            for obj in env.objects:
                if getattr(obj, "type", None) and obj.type.name == "TextAsset":
                    data = obj.read()
                    script = getattr(data, "m_Script", None)
                    if isinstance(script, str):
                        raw_bytes = script.encode("utf-8", "surrogateescape")
                    elif isinstance(script, (bytes, bytearray)):
                        raw_bytes = bytes(script)
                    if raw_bytes and b"FSB5" in raw_bytes:
                        break
            if not raw_bytes:
                return False
            mod = _probe_module()
            fsb5_off = mod._find_fsb5(raw_bytes)
            if fsb5_off == -1:
                return False
            cli = mod._default_vgmstream_dir() / "vgmstream-cli.exe"
            if not cli.exists():
                found = shutil.which("vgmstream-cli")
                if not found:
                    return False
                cli = Path(found)
            SFX_DIR.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory() as td:
                fsb = Path(td) / "vis_sfx.fsb"
                fsb.write_bytes(raw_bytes[fsb5_off:])
                # -i 忽略循环，-s 1 -S 0 一次导出全部 stream，?n 取流名作文件名
                mod._vgmstream(cli, ["-i", "-s", "1", "-S", "0", "-o", str(SFX_DIR / "?n.wav"), str(fsb)])
            if sfx_cues():
                marker.write_text("ok", encoding="utf-8")
                return True
        except Exception as e:  # noqa: BLE001
            print(f"[sfx] 解码失败: {e}")
        return False


def sfx_pool_for_skin(painting: str, voice_id: str | None = None) -> dict | None:
    """按通用分类 + 角色专属前缀返回当前皮肤可用的音效池。"""
    cues = sfx_cues()
    if not cues:
        return None
    pools: dict[str, list[str]] = {k: [] for k in _CATEGORY_PATTERNS}
    custom: list[str] = []
    char_prefix = (voice_id or "").lower()
    if not char_prefix and re.fullmatch(r"char\d{6}", (painting or "").lower()):
        char_prefix = painting.lower()
    for cue in cues:
        if char_prefix and cue.lower().startswith(char_prefix + "_"):
            custom.append(cue)
            continue
        for cat, pats in _CATEGORY_PATTERNS.items():
            if any(p.match(cue) for p in pats):
                pools[cat].append(cue)
                break
    pools = {k: v for k, v in pools.items() if v}
    if not pools and not custom:
        return None
    return {"pools": pools, "custom": custom}


def export_sfx(painting: str, dest_dir: Path, voice_id: str | None = None) -> dict | None:
    """仅复制本壁纸所需的通用 Foley + 角色专属 SFX .wav 到导出目录，返回前端配置。"""
    if not ensure_decoded():
        return None
    cfg = sfx_pool_for_skin(painting, voice_id=voice_id)
    if not cfg:
        return None
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    needed: set[str] = set(cfg.get("custom") or [])
    for clips in (cfg.get("pools") or {}).values():
        needed.update(clips)
    for clip in sorted(needed):
        src = SFX_DIR / f"{clip}.wav"
        if src.is_file():
            shutil.copy2(src, dest_dir / f"{clip}.wav")
    return cfg
