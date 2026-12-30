"""通用手机推送模块（适配 LoomWall 织影壁纸独立接收端）。

纯 Python 标准库实现，零额外依赖：
- discover_devices(): UDP 38471 广播自动发现局域网内打开了 LoomWall 的手机
- check_title_exists(): GET /api/check-title 检测手机壁纸库是否存在同名壁纸
- pack_project_zip(): 将导出的 web 壁纸项目目录打包为标准 UTF-8 STORE 模式 ZIP
- push_project_to_phone(): 通过 HTTP POST /api/upload 带 6 位配对码推送给手机
"""

from __future__ import annotations

import json
import os
import socket
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

DISCOVERY_PORT = 38471
DEFAULT_HTTP_PORT = 38470
DISCOVERY_PROBE = b"LOOMWALL_DISCOVER"


def _broadcast_addresses() -> list[str]:
    targets = {"255.255.255.255"}
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            parts = ip.split(".")
            if len(parts) == 4 and not ip.startswith("127."):
                targets.add(f"{parts[0]}.{parts[1]}.{parts[2]}.255")
    except OSError:
        pass
    return sorted(targets)


def discover_devices(timeout: float = 1.6) -> list[dict]:
    """扫描局域网内正在运行 LoomWall 的手机设备。"""
    found: dict[str, dict] = {}
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.settimeout(0.35)
        for target in _broadcast_addresses():
            try:
                sock.sendto(DISCOVERY_PROBE, (target, DISCOVERY_PORT))
            except OSError:
                continue

        deadline = time.monotonic() + max(0.5, float(timeout))
        while time.monotonic() < deadline:
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                info = json.loads(data.decode("utf-8", errors="replace"))
            except Exception:  # noqa: BLE001
                continue
            if info.get("service") != "loomwall":
                continue
            host = str(info.get("host") or addr[0]).strip()
            port = int(info.get("port") or DEFAULT_HTTP_PORT)
            key = f"{host}:{port}"
            found[key] = {
                "name": str(info.get("name") or host).strip(),
                "host": host,
                "port": port,
                "version": str(info.get("version") or ""),
            }
    finally:
        sock.close()
    return sorted(found.values(), key=lambda d: d["name"])


def check_title_exists(
    host: str,
    title: str,
    port: int = DEFAULT_HTTP_PORT,
    timeout: float = 3.0,
) -> dict:
    """检查手机端 LoomWall 壁纸库是否已存在同名壁纸。"""
    host = str(host or "").strip()
    port = int(port or DEFAULT_HTTP_PORT)
    title = str(title or "").strip()
    if not host or not title:
        return {"ok": False, "exists": False, "title": title}
    url = f"http://{host}:{port}/api/check-title?title={urllib.parse.quote(title, safe='')}"
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            data = json.loads(body) if body else {}
            return {
                "ok": bool(data.get("ok", True)),
                "exists": bool(data.get("exists", False)),
                "title": str(data.get("title") or title),
            }
    except Exception:  # noqa: BLE001
        return {"ok": False, "exists": False, "title": title}


def pack_project_zip(project_dir: str | Path, out_zip: str | Path | None = None) -> Path:
    """将导出的 web 壁纸目录打包为标准 UTF-8 ZIP 包（STORE 无压缩模式，速度极快）。"""
    src = Path(project_dir).resolve()
    if not src.is_dir():
        raise FileNotFoundError(f"壁纸目录不存在: {src}")
    if not (src / "index.html").is_file() and not (src / "project.json").is_file():
        raise ValueError(f"壁纸目录缺少 index.html / project.json: {src}")

    if out_zip is None:
        fd, tmp = tempfile.mkstemp(prefix="loomwall_", suffix=".zip")
        os.close(fd)
        dest = Path(tmp)
    else:
        dest = Path(out_zip).resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_STORED) as zf:
        for root, _, files in os.walk(src):
            for fn in files:
                low = fn.lower()
                if low.endswith(".tmp") or low in ("thumbs.db", ".ds_store"):
                    continue
                fp = Path(root) / fn
                arc = fp.relative_to(src).as_posix()
                zf.write(fp, arcname=arc)
    return dest


def _read_project_title(project_dir: Path) -> str:
    pj = project_dir / "project.json"
    if pj.is_file():
        try:
            data = json.loads(pj.read_text(encoding="utf-8-sig"))
            t = str(data.get("title") or "").strip()
            if t:
                return t
        except Exception:  # noqa: BLE001
            pass
    return project_dir.name


def push_project_to_phone(
    project_dir: str | Path,
    host: str,
    pair_code: str,
    port: int = DEFAULT_HTTP_PORT,
    title: str | None = None,
    replace_existing: bool = False,
    timeout: float = 120.0,
) -> dict:
    """将壁纸项目目录打包为 ZIP 并推送到指定手机的 LoomWall 接收端。"""
    src = Path(project_dir).resolve()
    host = str(host or "").strip()
    code = str(pair_code or "").strip()
    port = int(port or DEFAULT_HTTP_PORT)
    if not host:
        return {"ok": False, "error": "请填写手机 IP 地址或先扫描设备"}
    if not code or len(code) != 6 or not code.isdigit():
        return {"ok": False, "error": "请输入手机上显示的 6 位数字配对码"}

    wp_title = (title or _read_project_title(src)).strip()
    tmp_zip = pack_project_zip(src)
    try:
        zip_size = tmp_zip.stat().st_size
        if zip_size > 250 * 1024 * 1024:
            return {"ok": False, "error": f"壁纸包体积超过 250 MB 上限（当前 {zip_size / (1024 * 1024):.1f} MB）"}
        payload = tmp_zip.read_bytes()
        url = f"http://{host}:{port}/api/upload?code={urllib.parse.quote(code)}"
        req = urllib.request.Request(
            url,
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/zip",
                "Content-Length": str(len(payload)),
                "X-Pairing-Code": code,
                "X-Wallpaper-Title": urllib.parse.quote(wp_title, safe=""),
                "X-Replace-Existing": "true" if replace_existing else "false",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                res = json.loads(body) if body else {"ok": True}
                res.setdefault("zipSize", len(payload))
                res.setdefault("replaced", bool(replace_existing))
                return res
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            try:
                err_json = json.loads(err_body)
                return {"ok": False, "error": err_json.get("error") or f"HTTP {e.code}"}
            except Exception:  # noqa: BLE001
                return {"ok": False, "error": f"手机拒绝接收（HTTP {e.code}）"}
        except urllib.error.URLError as e:
            return {"ok": False, "error": f"无法连接手机 {host}:{port}（{e.reason}），请确认在同一 Wi-Fi 且已打开织影壁纸"}
    finally:
        try:
            tmp_zip.unlink(missing_ok=True)
        except OSError:
            pass
