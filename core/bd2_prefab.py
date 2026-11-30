"""从 BD2 Unity Prefab（illust_dating*.prefab）提取真实互动热区与规则 → interact.json。

直接解析 UnityPy 加载的 AssetBundle 中的 GameObject / RectTransform / MonoBehaviour：
- SpineInteractionGroupData: 各阶段默认待机（idleN）、道具与 Skin 映射、兴奋度全局槽配置；
- SpineInteractionPoint: 热区矩形/圆形（换算至 SkeletonGraphic 骨骼世界空间）、
  SkeletonUtilityBone 跟随骨骼名、点击/拖拽/长按/陀螺仪/连击/计量条/隐藏解锁/阶段推进。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


_KIND_MAP = {0: "touch", 1: "drag", 2: "gyro"}


def _mat_mul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    return [
        [
            a[0][0] * b[0][0] + a[0][1] * b[1][0],
            a[0][0] * b[0][1] + a[0][1] * b[1][1],
            a[0][0] * b[0][2] + a[0][1] * b[1][2] + a[0][2],
        ],
        [
            a[1][0] * b[0][0] + a[1][1] * b[1][0],
            a[1][0] * b[0][1] + a[1][1] * b[1][1],
            a[1][0] * b[0][2] + a[1][1] * b[1][2] + a[1][2],
        ],
        [0.0, 0.0, 1.0],
    ]


def _rt_local_mat(rt: dict[str, Any]) -> list[list[float]]:
    pos = rt.get("m_AnchoredPosition") or {"x": 0.0, "y": 0.0}
    rot = rt.get("m_LocalRotation") or {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
    sc = rt.get("m_LocalScale") or {"x": 1.0, "y": 1.0, "z": 1.0}
    qx, qy, qz, qw = rot["x"], rot["y"], rot["z"], rot["w"]
    r00 = 1.0 - 2.0 * (qy * qy + qz * qz)
    r01 = 2.0 * (qx * qy - qz * qw)
    r10 = 2.0 * (qx * qy + qz * qw)
    r11 = 1.0 - 2.0 * (qx * qx + qz * qz)
    return [
        [r00 * sc["x"], r01 * sc["y"], float(pos["x"])],
        [r10 * sc["x"], r11 * sc["y"], float(pos["y"])],
        [0.0, 0.0, 1.0],
    ]


def _rect_in_skeleton_space(
    rt_pid: int,
    rts: dict[int, dict[str, Any]],
    skel_rts: dict[int, str],
) -> tuple[dict[str, float] | None, str]:
    """沿 m_Father 向上累乘变换矩阵直至祖先 SkeletonGraphic，输出骨骼空间 AABB。"""
    if not rt_pid or rt_pid not in rts:
        return None, ""
    chain = []
    cur = rt_pid
    guard = 0
    while cur and cur in rts and cur not in skel_rts and guard < 64:
        chain.append(rts[cur])
        cur = (rts[cur].get("m_Father") or {}).get("m_PathID", 0)
        guard += 1
    if cur not in skel_rts:
        return None, ""

    mat = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    for node in reversed(chain):
        mat = _mat_mul(mat, _rt_local_mat(node))

    leaf = rts[rt_pid]
    sd = leaf.get("m_SizeDelta") or {"x": 100.0, "y": 100.0}
    piv = leaf.get("m_Pivot") or {"x": 0.5, "y": 0.5}
    x0, x1 = -piv["x"] * sd["x"], (1.0 - piv["x"]) * sd["x"]
    y0, y1 = -piv["y"] * sd["y"], (1.0 - piv["y"]) * sd["y"]
    pts = [
        (mat[0][0] * x + mat[0][1] * y + mat[0][2], mat[1][0] * x + mat[1][1] * y + mat[1][2])
        for x in (x0, x1)
        for y in (y0, y1)
    ]
    minx = min(p[0] for p in pts)
    maxx = max(p[0] for p in pts)
    miny = min(p[1] for p in pts)
    maxy = max(p[1] for p in pts)
    return {
        "x": round(minx, 2),
        "y": round(miny, 2),
        "w": round(maxx - minx, 2),
        "h": round(maxy - miny, 2),
    }, skel_rts[cur]


def _skel_stem_from_go(go_name: str) -> str:
    nm = (go_name or "").strip()
    if nm.startswith("SkeletonGraphic (") and nm.endswith(")"):
        return nm[len("SkeletonGraphic ("):-1].strip()
    return nm


def _point_key(tr: dict[str, Any]) -> str:
    return f"{int(tr.get('_spineInteractionGroupId', 1))}_{int(tr.get('_spineInteractionId', 0))}_{int(tr.get('spineInteractionToolId', 0))}"


def parse_dating_prefab(env: Any, prefab_stem: str) -> dict[str, Any] | None:
    """从 UnityPy Environment 中解析指定 {prefab_stem}.prefab 的全部互动规则。"""
    target_container = f"{prefab_stem.lower()}.prefab"
    gos: dict[int, dict[str, Any]] = {}
    rts: dict[int, dict[str, Any]] = {}
    rt_by_go: dict[int, int] = {}
    mbs: list[tuple[int, dict[str, Any]]] = []

    for obj in env.objects:
        if (getattr(obj, "container", "") or "").lower() != target_container:
            continue
        tname = getattr(obj.type, "name", "")
        if tname not in ("GameObject", "RectTransform", "MonoBehaviour"):
            continue
        try:
            tr = obj.read_typetree()
        except Exception:  # noqa: BLE001
            continue
        if tname == "GameObject":
            gos[obj.path_id] = tr
        elif tname == "RectTransform":
            rts[obj.path_id] = tr
            go_id = (tr.get("m_GameObject") or {}).get("m_PathID", 0)
            if go_id:
                rt_by_go[go_id] = obj.path_id
        else:
            mbs.append((obj.path_id, tr))

    if not mbs:
        return None

    skel_rts: dict[int, str] = {}
    util_bones: dict[int, dict[str, Any]] = {}
    group_data: dict[str, Any] = {}
    raw_points: list[tuple[int, dict[str, Any]]] = []

    for pid, tr in mbs:
        go_id = (tr.get("m_GameObject") or {}).get("m_PathID", 0)
        if "skeletonDataAsset" in tr and go_id in rt_by_go:
            skel_rts[rt_by_go[go_id]] = _skel_stem_from_go(gos.get(go_id, {}).get("m_Name", ""))
        elif "boneName" in tr and "mode" in tr and go_id:
            util_bones[go_id] = tr
        elif "_defaultSpineMotionByGroup" in tr:
            group_data = tr
        elif "_spineInteractionId" in tr:
            raw_points.append((pid, tr))

    if not raw_points:
        return None

    # 解析阶段与道具配置（SpineInteractionGroupData）
    groups: dict[str, dict[str, Any]] = {}
    for g in group_data.get("_defaultSpineMotionByGroup") or []:
        gid = str(int(g.get("InteractionPointGroupId", 1)))
        tools = []
        for t in g.get("InteractionToolGroupDatas") or []:
            tools.append({
                "id": int(t.get("ToolId", 0)),
                "skin": t.get("SpineSkinName") or "",
            })
        gs = g.get("_GaugeSettingData") or {}
        mm = gs.get("MinMaxScore") or {}
        lim = gs.get("AutoDecreaseScoreMinMaxLimit") or {}
        groups[gid] = {
            "id": int(gid),
            "idle": g.get("GroupDefaultSpineMotionName") or f"idle{gid}",
            "switchMotion": g.get("GroupSwitchSpineMotionName") or "",
            "tools": tools,
            "gauge": {
                "on": bool(gs.get("IsOn")),
                "min": int(mm.get("x", 0)),
                "max": int(mm.get("y", 100)),
                "start": int(gs.get("StartScore", 0)),
                "decayPerSec": float(gs.get("AutoDecreaseScorePerSecond", 0.0)),
                "decayMin": int(lim.get("x", 0)),
                "decayMax": int(lim.get("y", 100)),
            } if gs.get("IsOn") else None,
        }

    # 先建立 path_id -> point_key 索引，用于解析 _hiddenPointSettingData._hiddenPoints
    mb_key_by_pid = {pid: _point_key(tr) for pid, tr in raw_points}
    hidden_targets: set[int] = set()
    for _pid, tr in raw_points:
        hp = tr.get("_hiddenPointSettingData") or {}
        for ref in hp.get("_hiddenPoints") or []:
            rpid = (ref or {}).get("m_PathID", 0)
            if rpid:
                hidden_targets.add(rpid)

    points: list[dict[str, Any]] = []
    for pid, tr in raw_points:
        go_id = (tr.get("m_GameObject") or {}).get("m_PathID", 0)
        go_name = gos.get(go_id, {}).get("m_Name", "") or ""
        ub = util_bones.get(go_id, {})
        bone_name = (ub.get("boneName") or go_name.replace(" [Override]", "")).strip()
        bone_mode = int(ub.get("mode", 0))

        self_rt_id = (tr.get("_rectTransform") or {}).get("m_PathID", 0) or rt_by_go.get(go_id, 0)
        bz_rt_id = (tr.get("_interactionBoxZoneRectTransform") or {}).get("m_PathID", 0)
        active_rt_id = bz_rt_id if bz_rt_id and bz_rt_id in rts else self_rt_id
        rect, skel_stem = _rect_in_skeleton_space(active_rt_id, rts, skel_rts)
        if not rect:
            continue

        # 若使用独立 InteractionBoxZone，记录框中心相对骨节点中心的静态偏移
        bone_offset = {"dx": 0.0, "dy": 0.0}
        if bz_rt_id and bz_rt_id != self_rt_id and self_rt_id in rts:
            self_rect, _ = _rect_in_skeleton_space(self_rt_id, rts, skel_rts)
            if self_rect:
                cx_box = rect["x"] + rect["w"] / 2.0
                cy_box = rect["y"] + rect["h"] / 2.0
                cx_bone = self_rect["x"] + self_rect["w"] / 2.0
                cy_bone = self_rect["y"] + self_rect["h"] / 2.0
                bone_offset = {
                    "dx": round(cx_box - cx_bone, 2),
                    "dy": round(cy_box - cy_bone, 2),
                }

        shape = int(tr.get("_interactionZoneShape", 0))
        rect["shape"] = shape

        # 拖拽目的地列表
        destinations: list[dict[str, Any]] = []
        dest_refs = list(tr.get("_destinations") or [])
        single_dest = tr.get("_interactionPointDestination") or {}
        if not dest_refs and single_dest.get("m_PathID"):
            dest_refs = [single_dest]
        for idx, dref in enumerate(dest_refs):
            drt_id = (dref or {}).get("m_PathID", 0)
            if not drt_id:
                continue
            # destination 可能直接指向 RectTransform，或指向 GameObject
            if drt_id not in rts and drt_id in rt_by_go:
                drt_id = rt_by_go[drt_id]
            drect, _ = _rect_in_skeleton_space(drt_id, rts, skel_rts)
            if drect:
                dgo_id = (rts[drt_id].get("m_GameObject") or {}).get("m_PathID", 0)
                dgo_name = gos.get(dgo_id, {}).get("m_Name", "")
                dub = util_bones.get(dgo_id, {})
                dbone = (dub.get("boneName") or dgo_name.replace(" [Override]", "")).strip()
                destinations.append({
                    **drect,
                    "index": idx,
                    "bone": dbone if dbone and not dbone.lower().startswith("interaction") else "",
                })

        mix = [m for m in (tr.get("PlayMixAnimNames") or []) if m]
        motions: list[str] = []
        pmn = tr.get("PlayMotionName") or ""
        if pmn:
            motions.append(pmn)
        for m in tr.get("_playMotionNames") or []:
            if m and m not in motions:
                motions.append(m)

        lp = tr.get("_longPressSettingData") or {}
        lp_type = int(lp.get("ActionType", 0))
        long_press = None
        if lp_type != 0:
            loops = [x for x in ([lp.get("LoopMixAnimationName")] + list(lp.get("LoopMixAnimationNames") or [])) if x]
            fails = [x for x in ([lp.get("FailMixAnimationName")] + list(lp.get("FailMixAnimationNames") or [])) if x]
            succs = [x for x in ([lp.get("SuccessMixAnimationName")] + list(lp.get("SuccessMixAnimationNames") or [])) if x]
            long_press = {
                "type": lp_type,
                "threshold": float(lp.get("ThresholdTime", 1.0)),
                "loops": list(dict.fromkeys(loops)),
                "fails": list(dict.fromkeys(fails)),
                "successes": list(dict.fromkeys(succs)),
            }

        gy = tr.get("_gyroSettingData") or {}
        gy_type = int(gy.get("_actionType", 0))
        gyro = None
        if gy_type != 0:
            gyro = {
                "type": gy_type,
                "threshold": float(gy.get("_movePointThreshold", 10.0)),
                "sensitivity": float(gy.get("_movePointSensitivity", 500.0)),
            }

        ga = tr.get("_gaugeSettingData") or {}
        gauge = None
        if ga.get("IsOn"):
            mm = ga.get("InteractableMinMaxRange") or {}
            gauge = {
                "min": int(mm.get("x", 0)),
                "max": int(mm.get("y", 100)),
                "scores": [int(s) for s in (ga.get("Scores") or [])],
            }

        hp = tr.get("_hiddenPointSettingData") or {}
        unlock_keys = []
        for ref in hp.get("_hiddenPoints") or []:
            rpid = (ref or {}).get("m_PathID", 0)
            if rpid in mb_key_by_pid:
                unlock_keys.append(mb_key_by_pid[rpid])

        pt_entry: dict[str, Any] = {
            "key": _point_key(tr),
            "group": int(tr.get("_spineInteractionGroupId", 1)),
            "id": int(tr.get("_spineInteractionId", 0)),
            "tool": int(tr.get("spineInteractionToolId", 0)),
            "kind": _KIND_MAP.get(int(tr.get("_interactionActionType", 0)), "touch"),
            "go": go_name,
            "skel": skel_stem,
            "bone": bone_name,
            "mode": bone_mode,
            "rect": rect,
            "mix": mix,
        }
        if bone_offset["dx"] or bone_offset["dy"]:
            pt_entry["boneOffset"] = bone_offset
        if destinations:
            pt_entry["destinations"] = destinations
        if tr.get("PlayMixAnimNameWhenActionStop"):
            pt_entry["stopMix"] = tr["PlayMixAnimNameWhenActionStop"]
        if tr.get("IsPlayRandomMixAnim"):
            pt_entry["randomMix"] = True
        if int(tr.get("ClickMaxCount", 0)) > 0:
            pt_entry["clickMax"] = int(tr["ClickMaxCount"])
            pt_entry["clickReset"] = float(tr.get("ContinuousClickResetTime", 1.0))
        elif pt_entry["mix"] and len(pt_entry["mix"]) > 1:
            pt_entry["clickReset"] = float(tr.get("ContinuousClickResetTime", 1.0))
        if motions:
            pt_entry["motions"] = motions
        if tr.get("IsNextStateWhenActionEnd"):
            pt_entry["nextStage"] = True
        if long_press:
            pt_entry["longPress"] = long_press
        if gyro:
            pt_entry["gyro"] = gyro
        if gauge:
            pt_entry["gauge"] = gauge
        if unlock_keys:
            pt_entry["unlocks"] = list(dict.fromkeys(unlock_keys))
            pt_entry["unlockDuration"] = float(hp.get("_durationTime", 5.0))
        if pid in hidden_targets:
            pt_entry["hidden"] = True

        points.append(pt_entry)

    points.sort(key=lambda p: (p["group"], p["id"], p["tool"], p["go"]))
    return {
        "version": 1,
        "prefab": prefab_stem,
        "allowClickToolDuringAnim": bool(group_data.get("_isAllowClickToolDuringAnim", 1)),
        "groups": groups,
        "points": points,
    }


def extract_dating_interact(env: Any, keywords: list[str] | None, out_dir: Path) -> bool:
    """若 keywords 命中 bundle 内的 illust_dating*.prefab，提取 interact.json 到 out_dir。"""
    if not keywords:
        return False
    dating_kw = next((k.lower() for k in keywords if k.lower().startswith("illust_dating")), None)
    if not dating_kw:
        return False
    data = parse_dating_prefab(env, dating_kw)
    if not data:
        return False
    (out_dir / "interact.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return True
