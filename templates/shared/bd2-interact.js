// BD2 立绘互动引擎（单源共享：预览 SpinePreview.vue 与壁纸 wallpaper_spine.html
// 都加载本文件，改一处两边同步——与预乘 alpha 铁律同一维护模式）。
//
// 背景（2026-08 实测结论，见 AGENTS.md）：
//   BD2 skel/prefab 资产里【没有】官方分部位命中区数据（无 BoundingBoxAttachment、
//   VP_IllustViewer 只有全身锚点 BoxCollider）。官方的「摸头/摸身体→不同反应」逻辑
//   编译在游戏代码里。因此本引擎用"语义骨骼锚点 + 区域启发式"重建交互：
//   - 主立绘骨架骨骼名语义清晰（head/chest/hand_l/hip_trans/leg_l…）→ 锚点跟随动画姿态；
//   - 命中区测试在世界坐标做最近锚点分类（带合成兜底锚点 + 语义加成）；
//   - 反应 = 官方 _faceN 表情动画（track1 叠加）+ 按区域情绪组挑 Int_{Mood} 互动语音
//     （Smile/Sigh/Surprise/Excitement/Neutral，cue 全部是官方原声）。
// 本文件必须保持零依赖（不引用 spine 全局、不访问 DOM 之外的浏览器特性），
// 通过参数注入 skeleton / renderer 回调，保证在 Vue 组件与 WE 壁纸两个宿主中行为一致。

;(function () {
  'use strict';

  // ===== 动画集识别 ==========================================================
  // BD2 有两代互动立绘命名体系：
  //   第一代（主立绘 + 早期约会，如 illust_dating2）：idle / motion / _face0..N (+_talk)
  //     → 表情反应叠加 track1，body 保持 idle 循环
//   第二代（互动约会，如 illust_dating11/dating14/18 实测）：
//     idle1..N + mix{K}_(步)_[变体][_{long|loop|end}] + motion{K}_*
//     → 章节图行走（见 _decideInner 内注释）：mix 步进回本章 idleK；
//       motion 是【从本章 idleK 出发的过渡桥】（宿主 computeMotionTargets 用
//       附件状态指纹实测其终态，如 dating11 的 1_9→idle2、2_1→idle3、3_0→idle2），
//       播完待机=终态章 idle，指针推进；目标=本章的 motion 是章内反应。
  // 返回 profile.style ∈ 'face' | 'mix' | 'none'（bd2 布尔保留兼容旧调用）。

  // mix 段名语法（dating11/14/18/20/21 实测并集）：
  //   mix{章}_{步}[_{变体}][_{修饰}]，修饰 ∈ long|loop|end（long/loop 可带序号：
  //   mix1_1_long1..long20 + loop1..loop20 = 长演出分段+各自停留循环）。
  // 返回 { chap, step, variant(0=无), mod(0=无,1=long,2=loop,3=end), modN } 或 null。
  function parseMixName(n) {
    var m = /^mix(\d+)_(\d+)(?:_(\d+))?(?:_(long|loop|end)(\d*))?$/.exec(n);
    if (!m) return null;
    var modMap = { long: 1, loop: 2, end: 3 };
    return {
      chap: parseInt(m[1], 10),
      step: parseInt(m[2], 10),
      variant: m[3] ? parseInt(m[3], 10) : 0,
      mod: m[4] ? modMap[m[4]] : 0,
      modN: m[5] ? parseInt(m[5], 10) : 0,
    };
  }

  function detect(animNames) {
    var faces = [];
    var faceTalk = [];
    var hasMotion = false;
    var hasIdleTalk = false;
    var mixPools = {};        // { "1": [mix1_...], "2": [...] }
    var idles = [];           // 第二代多待机：['idle1','idle2']
    var motions = [];         // 第二代整身动作：motion1_22 等
    for (var i = 0; i < animNames.length; i++) {
      var n = animNames[i];
      if (/^_face\d+$/i.test(n)) faces.push(n);
      else if (/^_face\d+_talk$/i.test(n)) faceTalk.push(n);
      else if (n === 'motion') hasMotion = true;
      else if (n === 'idle_talk') hasIdleTalk = true;
      else if (/^idle\d*$/i.test(n)) idles.push(n);
      else if (/^motion\d+(_\d+)?$/i.test(n)) motions.push(n);
      else {
        var mm = parseMixName(n);
        if (mm) {
          var key = 'mix' + mm.chap;
          if (!mixPools[key]) mixPools[key] = [];
          mixPools[key].push(n);
        }
      }
    }
    faces.sort(function (a, b) {
      return parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10);
    });
    var style = faces.length > 0 ? 'face'
      : ((Object.keys(mixPools).length > 0 || motions.length > 0) ? 'mix'
      : (hasMotion ? 'motion' : 'none'));
    // style 'motion'（2026-10 新世代互动皮肤实测，如魔都精兵联动 Special Date）：
    //   骨架只有 idle + motion（无 _faceN 无 mix），槽位带 *_touch 触点标记——
    //   点击播 motion 整身反应，与第一代表情皮同源但无表情可叠。
    return {
      bd2: style !== 'none', style: style,
      faces: faces, faceTalk: faceTalk,
      hasMotion: hasMotion, hasIdleTalk: hasIdleTalk,
      mixPools: mixPools, idles: idles.sort(), motions: motions.sort(),
    };
  }

  // ===== 区域定义 ============================================================
  // pat 用于匹配骨骼名（主立绘骨骼命名实测有 head/neck/chest_r/hand_l/finger_*/…，
  // 约会立绘较匿名但有 touch_point 特效锚点）。patAll 为保底正则（后缀变体）。

  var ZONE_DEFS = [
    { id: 'head',  label: '头部', moods: ['Smile', 'Neutral'],
      pat: /^(head|head_\w*|b_head\w*|face\w*|eye\w*|eyebrow\w*|eyeline\w*|eyeball\w*|mouth\w*|ear\w*|hair_f\w*|cheek\w*)$/,
      anchorBiasY: 1.00 },
    { id: 'chest', label: '胸口', moods: ['Excitement', 'Surprise', 'Sigh'],
      pat: /^(chest\w*|bust\w*|breast\w*|b_body\w*|b_sh_\w*)$/, anchorBiasY: 0.72 },
    { id: 'belly', label: '腹部', moods: ['Neutral', 'Sigh'],
      pat: /^(belly|stomach|abdomen|body2?|b_body1)$/, anchorBiasY: 0.50 },
    { id: 'hip',   label: '腰部', moods: ['Surprise', 'Excitement'],
      pat: /^(hip\w*|waist\w*|skirt\w*|b_obi\w*)$/, anchorBiasY: 0.32 },
    { id: 'arm',   label: '手臂', moods: ['Neutral', 'Smile'],
      pat: /(arm|hand|finger|shoulder|sleeve)/, patAny: true, anchorBiasY: 0.62 },
    { id: 'leg',   label: '腿部', moods: ['Surprise', 'Neutral'],
      pat: /(leg|foot|knee|thigh|calf|shoe|sock|heel)/, patAny: true, anchorBiasY: 0.15 },
  ];

  // 无语义骨骼时按内容包围盒比例生成兜底锚点（y 相对 box 底部比例）
  var FALLBACK_RATIO = {
    head:  { x: 0.50, y: 0.90 },
    chest: { x: 0.50, y: 0.70 },
    belly: { x: 0.50, y: 0.52 },
    hip:   { x: 0.50, y: 0.36 },
    arm:   { x: 0.18, y: 0.64 },   // 取左臂位置（镜像由 bones 命中时解决）
    leg:   { x: 0.40, y: 0.12 },
  };

  function buildZones(skeleton) {
    var zones = [];
    for (var z = 0; z < ZONE_DEFS.length; z++) {
      var def = ZONE_DEFS[z];
      var bones = [];
      for (var i = 0; i < skeleton.bones.length; i++) {
        var b = skeleton.bones[i];
        // 统一小写后再匹配：第二代约会骨架骨骼是 B_ 前缀（B_head/B_arm_L_A…）
        var nm = (((b.data && b.data.name) || b.name || '') + '').toLowerCase();
        var hit = false;
        if (def.patAny) hit = def.pat.test(nm);
        else hit = def.pat.test(nm) || nm.indexOf(def.id) === 0;
        if (hit) bones.push({ name: nm, worldX: b.worldX || 0, worldY: b.worldY || 0 });
      }
      zones.push({
        id: def.id, label: def.label, moods: def.moods.slice(),
        biasY: def.anchorBiasY, bones: bones, matched: bones.length > 0,
      });
    }
    return zones;
  }

  // ===== 点击分类 ============================================================
  // 世界坐标 wp={x,y} → 最近语义锚点。评分 = 距离 / 半径 × 修正系数：
  //   - 有真实骨骼锚点的区域取所有命中骨骼里距点击最近的那个（天然跟随动画姿态）；
  //   - 无骨骼命中的区域用包围盒比例兜底锚点，且距离罚系数 1.6（能赢但让位于真锚点）。
  // 返回 {zone:{id,label,moods}} 或 null（点击落在角色框外不触发——壁纸场景
  // 不能一点背景就出声）。
  // box 允许传 null：引擎内部用锚点自身范围定界（第二代互动约会骨架内嵌整幅
  // 背景 mesh，宿主的逐附件包围盒会被背景撑爆导致框外判定完全失效）。

  function boxOf(zones) {
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < zones.length; i++) {
      var bs = zones[i].bones;
      for (var k = 0; k < bs.length; k++) {
        if (bs[k].worldX < minX) minX = bs[k].worldX;
        if (bs[k].worldX > maxX) maxX = bs[k].worldX;
        if (bs[k].worldY < minY) minY = bs[k].worldY;
        if (bs[k].worldY > maxY) maxY = bs[k].worldY;
      }
    }
    if (!Number.isFinite(minX)) return null;
    return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
  }

  function classify(zones, box, wp) {
    box = box || boxOf(zones);
    if (!box) return null;
    // 锚点范围外扩 15%（头/脚等边缘锚点不是几何边界）；
    // 宽度兜底 0.35H：正面直立姿锚点可能水平塌缩成一条线（头在身体正上方）
    var W0 = box.maxX - box.minX;
    var H0 = box.maxY - box.minY;
    if (!(Math.max(W0, H0) > 1)) return null;
    var cx = (box.minX + box.maxX) / 2, cy = (box.minY + box.maxY) / 2;
    var H = Math.max(H0 * 1.15, 2);
    var W = Math.max(W0 * 1.15, H * 0.35);
    var mx = 0.06 * Math.max(W, H); // 允许贴边的手感余量
    if (wp.x < cx - W / 2 - mx || wp.x > cx + W / 2 + mx ||
        wp.y < cy - H / 2 - mx || wp.y > cy + H / 2 + mx) return null;

    var best = null;
    for (var i = 0; i < zones.length; i++) {
      var zone = zones[i];
      var score = Infinity;
      if (zone.matched) {
        for (var k = 0; k < zone.bones.length; k++) {
          var bn = zone.bones[k];
          var dx = bn.worldX - wp.x, dy = bn.worldY - wp.y;
          // 横向距离加权 1.25：躯干左右分区主要靠水平轴
          var d = Math.sqrt(dx * dx * 1.5625 + dy * dy);
          if (d < score) score = d;
        }
        score /= (H * 0.42);
      } else {
        var fr = FALLBACK_RATIO[zone.id] || { x: 0.5, y: 0.5 };
        var fx = cx - W / 2 + fr.x * W;
        var fy = cy - H / 2 + fr.y * H;
        var dx2 = fx - wp.x, dy2 = fy - wp.y;
        score = Math.sqrt(dx2 * dx2 * 1.5625 + dy2 * dy2) / (H * 0.42) * 1.6;
      }
      if (!best || score < best.score) best = { zone: zone, score: score };
    }
    return best ? { zone: best.zone } : null;
  }

  // 决策入口：宿主每次点击调用。opts 由宿主保存传递：
  //   opts.motionCooldownUntil —— 整身大动作冷却截止
  // 顺序播放模型下【点击任意位置都触发】（旧的分部位命中已废弃）：
  //   mix 皮肤严格沿官方序列推进，位置不参与决策；语音情绪按点击次数在五类
  //   Int_{Mood} 间轮换，保证每种官方反应语音都会出现。
  // 返回 { zone, anim, mode, idle, motion }：
  //   mode='overlay' —— 表情类，叠加 track1（第一代 face 集）
  //   mode='full'    —— 整段演出，track0 单发播完回 idle 循环（mix/motion）
  //   idle —— full 模式建议回退的待机动画名
  var lastFaceIndex = -1;
  var _mixStep = 0; // mix 顺序播放的全局指针（resetMix 归零）
  var MOOD_CYCLE = ['Smile', 'Neutral', 'Sigh', 'Surprise', 'Excitement'];
  var _moodIdx = 0;

  function decide(profile, zones, box, wp, opts) {
    opts = opts || {};
    var zone = { id: 'tap', label: '', moods: [MOOD_CYCLE[_moodIdx % MOOD_CYCLE.length]] };
    var now = Date.now();

    var reacted = _decideInner(profile, zone, opts, now);
    if (reacted) _moodIdx++;
    return reacted;
  }

  function _decideInner(profile, zone, opts, now) {
    if (profile.style === 'motion') {
      // 新世代互动皮肤（idle + motion）：点击播 motion 整身反应
      return { zone: zone, anim: 'motion', mode: 'full' };
    }
    if (profile.style === 'face') {
      var pool = profile.faces;
      if (!pool.length) return null;
      var idx = Math.floor(Math.random() * pool.length);
      if (pool.length > 1 && idx === lastFaceIndex) idx = (idx + 1) % pool.length;
      lastFaceIndex = idx;
      var cdOk = now >= (opts.motionCooldownUntil || 0);
      return {
        zone: zone,
        anim: pool[idx],
        mode: 'overlay',
        motion: !!(profile.hasMotion && cdOk && Math.random() < 0.22),
      };
    }

    // mix 风格（第二代互动约会）：章节模型（2026-08 附件状态指纹实测，dating11/dating14）：
    //   - 章节 = idle{K} + 内容（mix{K} 剧情段 和/或 motion{K}_* 反应动画）；
    //     没有对应 idle 的编号不成章（无处待机）。
    //   - mix{K}↔idle{K} 按数字配对（mix3_1_1 单播结束态=idle3 状态，0 槽位差）；
    //     mix 片段自带 t=0 附件键，跨章节播放时自己建立本章状态，无需过场桥。
    //   - motion{K}_* 是第 K 章的点击反应，起止状态都在本章（motion1_9 起止≈idle1、
    //     motion3_0 起止=idle3）——【不是】章节间的过渡桥；旧版把它们当桥播完硬切
    //     下一章 idle，造成状态相差 200+ 附件槽的大跳变（"闪现别的 idle"的根源）。
    //   - 每章的步进序列 = mix{K} 各步（数值序；数字变体在前，long 分段随后、
    //     loop 停留段配对为前一步的 hold——播完循环 hold 等下次点击而非回 idle，
    //     end 收尾垫底）+ motion{K} 反应（seq 序）追加在本章末尾，
    //     每步播完回本章 idle{K}（有 hold 则循环 hold）。
    //   - 章末不插桥：下一步自然进入 K+1 章的首段（其 t=0 附件键完成状态切换）。
    //   排序必须按数值而非字典序（mix1_20 在 mix1_3 之后）。
    if (!profile._playlist) {
      var idleOfNum = {};
      for (var q = 0; q < profile.idles.length; q++) {
        var im = /^idle(\d+)$/.exec(profile.idles[q]);
        if (im) idleOfNum[parseInt(im[1], 10)] = profile.idles[q];
      }
      var mixByChap = {};
      Object.keys(profile.mixPools).forEach(function (g) {
        var num = parseInt(g.replace('mix', ''), 10);
        mixByChap[num] = (profile.mixPools[g] || []).map(function (n) {
          var pm = parseMixName(n);
          if (!pm) return null;
          // 排序：同一步内，数字变体(_1/_2)在前（按变体号），修饰变体在后——
          // long/loop 按 modN 配对交错（long1→loop1→long2→loop2…），end 收尾垫底
          var grp = pm.variant > 0 ? 0 : 1;
          return {
            n: n, step: pm.step, mod: pm.mod, modN: pm.modN,
            k1: grp, k2: grp === 0 ? pm.variant : pm.modN, k3: pm.mod,
            hold: null,
          };
        }).filter(Boolean).sort(function (a, b) {
          return (a.step - b.step) || (a.k1 - b.k1) || (a.k2 - b.k2) || (a.k3 - b.k3);
        });
        // loop 停留段配对：挂到同一步内、同 modN、排序紧邻其前的那个变体上
        // （long1→loop1）；它不作为独立步进（避免重复播放）。
        for (var li = 0; li < mixByChap[num].length; li++) {
          var e = mixByChap[num][li];
          if (e.mod !== 2) continue;
          for (var lj = li - 1; lj >= 0; lj--) {
            var p = mixByChap[num][lj];
            if (p.step !== e.step || p.modN !== e.modN || p.mod === 2) continue;
            p.hold = e.n;
            e.consumed = true;
            break;
          }
        }
      });
      var motByChap = [];
      for (var mi = 0; mi < profile.motions.length; mi++) {
        var mm2 = /^motion(\d+)(?:_(\d+))?$/.exec(profile.motions[mi]);
        if (!mm2) continue;
        motByChap.push({
          chap: parseInt(mm2[1], 10),
          name: profile.motions[mi],
          seq: parseInt(mm2[2] || '0', 10),
        });
      }
      // 章节编号 = 有 mix 池或有 motion 的编号 ∩ 有对应 idle 的编号
      // （注意 motByChap 是数组，章节号要取条目的 chap 字段，不能拿数组下标）
      var chapSeen = {};
      Object.keys(mixByChap).forEach(function (k) { chapSeen[k] = 1; });
      for (var cm = 0; cm < motByChap.length; cm++) chapSeen[motByChap[cm].chap] = 1;
      var chapters = Object.keys(chapSeen).map(Number)
        .filter(function (n) { return idleOfNum[n]; })
        .sort(function (a, b) { return a - b; });
      // 【章节推进（默认开）】点击按章节图行走推进故事：本章 mix 步进 → 章内反应
      // → 过桥进下一章（桥的终态即新章待机，全程附件连续——已实测打断/自然播完
      // 均 0 残留）。"点着点着待机变了"是故事推进的正常表现。
      var LOCK_CHAPTER = false;
      if (LOCK_CHAPTER && chapters.length > 1) chapters = [chapters[0]];
      // 章↔待机配对：宿主实测的 homeIdle 优先（dating20 等皮肤故事链整体错一章，
      // 按数字回待机会闪现真正别章的样子），缺省回退按数字
      function homeIdleOf(ch) {
        return (profile.homeIdle && profile.homeIdle[ch]) || idleOfNum[ch];
      }
      var homeToChap = {};
      for (var hc = 0; hc < chapters.length; hc++) {
        var h = homeIdleOf(chapters[hc]);
        if (h != null && homeToChap[h] == null) homeToChap[h] = chapters[hc];
      }
      // motion 分拣（目标由宿主 computeMotionTargets 实测，缺省=本章反应）：
      //   目标 idle = 本章的实测家 → 章内反应（播完回本章待机）；
      //   目标 idle = 别章的家 → 过场桥（仅锁章模式关闭时用于章节推进；
      //     锁章模式下跨章桥直接不进播放列表——没有章节推进，桥就是孤儿动画）
      var targets = profile.motionTargets || {};
      function chapterOfIdleName(name) {
        var ch = name ? homeToChap[name] : null;
        return ch != null ? ch : null;
      }
      var motionsOf = {};
      for (var co = 0; co < chapters.length; co++) motionsOf[chapters[co]] = { react: [], bridge: [] };
      for (var mi2 = 0; mi2 < motByChap.length; mi2++) {
        var src = motByChap[mi2].chap;
        if (!motionsOf[src]) continue;
        var tn = motByChap[mi2].name;
        var tChap = chapterOfIdleName(targets[tn]);
        if (tChap != null && tChap !== src) {
          if (!LOCK_CHAPTER) motionsOf[src].bridge.push({ name: tn, seq: motByChap[mi2].seq, to: tChap, idle: targets[tn] || homeIdleOf(tChap) });
        } else if (LOCK_CHAPTER && (profile.motionReturnDist || {})[tn] > 30) {
          // 锁章模式：跨章桥播完拽回家会闪（距离过大），不进播放列表
          continue;
        } else {
          motionsOf[src].react.push({ name: tn, seq: motByChap[mi2].seq });
        }
      }
      for (var ck in motionsOf) {
        motionsOf[ck].react.sort(function (a, b) { return a.seq - b.seq; });
        motionsOf[ck].bridge.sort(function (a, b) { return a.seq - b.seq; });
      }
      // 章节图行走：播本章 mix 步进 → 本章反应 → 过一座桥（指针落到目标章；
      // 多桥按访问次数轮换）。桥的目标章必须【尚未访问】才走（否则全部内容
      // 访问完毕前不提前回环，防止 2→1 这类回基地桥把未访问章节绕过去）；
      // 全部章节都访问过后桥自由轮换。无桥时按编号推进到下一个【未访问】章
      // （其首段 t=0 附件键自行建立状态）。播放列表循环取用（%length）。
      var playlist = [];
      var cur = chapters[0];
      var visit = {};
      var seenChap = {};
      var rot = 0; // 全部章节访问完后的全局轮转（防卡死在相邻两章间）
      // 容量按【条目数】估算：全部内容 × 2 + 余量（守卫只防异常死循环）
      var cap = 32;
      for (var cv = 0; cv < chapters.length; cv++) cap += (mixByChap[chapters[cv]] || []).length;
      for (var ck2 in motionsOf) cap += motionsOf[ck2].react.length + motionsOf[ck2].bridge.length;
      cap = cap * 2 + 16;
      var guard = cap * 4;
      while (playlist.length < cap && guard-- > 0) {
        var curIdle2 = homeIdleOf(cur);
        var steps2 = mixByChap[cur] || [];
        for (var st2 = 0; st2 < steps2.length; st2++) {
          if (steps2[st2].consumed) continue; // loop 停留段已作为前一步的 hold
          playlist.push({ anim: steps2[st2].n, idle: steps2[st2].hold || curIdle2, hold: !!steps2[st2].hold });
        }
        visit[cur] = (visit[cur] || 0) + 1;
        seenChap[cur] = 1;
        var info = motionsOf[cur] || { react: [], bridge: [] };
        var moved = false;
        for (var ri = 0; ri < info.react.length; ri++) {
          // 章内反应 motion：实测起止态都≈本章家（returnDist 小），回自家安全且保呼吸
          playlist.push({ anim: info.react[ri].name, idle: curIdle2 });
        }
        var allSeen = Object.keys(seenChap).length >= chapters.length;
        for (var bi2 = 0; bi2 < info.bridge.length && !moved; bi2++) {
          var b = info.bridge[(visit[cur] - 1 + bi2) % info.bridge.length];
          if (!allSeen && seenChap[b.to]) continue; // 还有未访问章节时不提前回环
          // 过桥：终态=目标章家（实测），桥后回目标章家待机
          playlist.push({ anim: b.name, idle: b.idle || homeIdleOf(b.to) });
          cur = b.to;
          moved = true;
        }
        if (!moved) {
          // 无可走桥：优先推进到未访问章，否则全局轮转（保证每章的桥都会被走到）
          var nxt = null;
          for (var uu = 0; uu < chapters.length; uu++) {
            if (!seenChap[chapters[uu]]) { nxt = chapters[uu]; break; }
          }
          if (nxt == null) nxt = chapters[(rot++) % chapters.length];
          cur = nxt;
        }
      }
      profile._playlist = playlist;
      // 链式续播标记（buildChainNext 实测）：链上段播完自动续播下一段；
      // hold 停留段是官方编排的暂停点，不自动续。
      for (var ci = 0; ci < playlist.length; ci++) {
        var ce = playlist[ci];
        ce.chain = (ce.hold || !profile.chainNext) ? null : (profile.chainNext[ce.anim] || null);
      }
    }
    var pl = profile._playlist;
    if (!pl || !pl.length) return null;
    if (!Number.isFinite(_mixStep)) _mixStep = 0;
    var item = pl[_mixStep % pl.length];
    _mixStep++;
    return {
      zone: zone,
      anim: item.anim,
      mode: 'full',
      idle: item.idle,
      chain: item.chain || null,
    };
  }

  // 外部在皮肤切换/重建 profile 时调用：新皮肤序列从头开始
  function resetMix() { _mixStep = 0; }

  // 链式续播：宿主在一段播完时调用，expected=该段实测的 chain 目标。
  // 下一播放列表条目正是目标段（中间没被 hold/反应隔开）才续播并推进指针；
  // 否则返回 null（宿主回待机等点击）。点击推进与自动续播共用同一指针，
  // 链式演出中点击 = 跳进下一段（cleanSwitch 无缝），不会错位。
  function advanceAuto(profile, expected) {
    if (!profile || !profile._playlist || !profile._playlist.length) return null;
    if (!expected) return null;
    if (!Number.isFinite(_mixStep)) _mixStep = 0;
    var item = profile._playlist[_mixStep % profile._playlist.length];
    if (!item || item.anim !== expected) return null;
    _mixStep++;
    return { anim: item.anim, idle: item.idle, chain: item.chain || null };
  }

  // ===== 附件状态指纹实测（章节配对 + motion 终态） =========================
  // 章节与待机的配对、motion 的终态都【无法从动画名推断】：
  //   - 多数皮肤 mix{K} 配 idle{K}，但 dating20 实测 mix7 的家是 idle6、mix5 的家
  //     是 idle4（故事链整体错一章）——按数字回待机 = 每段播完闪现真正别章的样子；
  //   - motion{K}_* 是从本章出发的过渡桥（dating11：1_9→idle2、2_1→idle3、
  //     3_0/4_0→回基地），终态各不相同。
  // 唯一可靠判据是附件状态指纹。判定算法（对正确配对的皮肤零影响）：
  //   家 idle = 让本章开场链（前 3 段连续播放）【入场跳变】最小的 idle
  //   （从 live idleI 接播首段，采样 0.05s 时的附件差；正确配对时接近 0，
  //    错配时是百级大跳变）。
  // motion 终态 = 从源章的【实测家 idle】接播，结束态与各 idle 实时状态比附件差。
  // 引擎保持零依赖：骨架/状态对象由宿主通过 createState() 注入，结果写回
  // profile.homeIdle（{章节号: idle 名}）与 profile.motionTargets（{motion 名: idle 名}）。
  //
  // 阶段骨架（2026-10 实测 illust_dating22 起，多章约会皮每章独立骨架）：
  //   宿主注入 profile.animPhase（{动画名: 阶段键}）与 profile.phases（有序阶段键），
  //   createState(animName) 按动画所属阶段返回对应骨架的状态。探测全部按阶段隔离：
  //   家 idle 只在动画同阶段的 idle 里选；motion 终态只与同阶段 idle 比对，
  //   最小差 > CROSS_PHASE_DIST(30) 视为【跨阶段桥】——目标 = 下一阶段的实测家
  //   idle（如 dating22 的 motion1_21 终态与 idle1 差 97，实为第一章终章演出，
  //   接第二章 idle2），由宿主在阶段切换时换渲染骨架。无 animPhase 时行为与
  //   单骨架皮肤完全一致。
  var CROSS_PHASE_DIST = 30;

  function computeMotionTargets(profile, createState) {
    if (!profile.motionTargets) profile.motionTargets = {};
    if (!profile.homeIdle) profile.homeIdle = {};
    var idleNum = function (name) { var m = /^idle(\d+)$/.exec(name); return m ? parseInt(m[1], 10) : 0; };
    var animPhase = profile.animPhase || null;
    var phaseOrder = profile.phases || null;
    function phaseOf(anim) {
      return (animPhase && animPhase[anim]) || '1';
    }
    function nextPhaseIdle(phase) {
      // 跨阶段桥的目标 = 下一阶段（按宿主给的顺序，末阶段回卷首）的实测家 idle
      if (!phaseOrder || !phaseOrder.length) return null;
      var idx = phaseOrder.indexOf(phase);
      if (idx < 0) return null;
      var nxt = phaseOrder[(idx + 1) % phaseOrder.length];
      for (var key in profile.homeIdle) {
        if (phaseOf(profile.homeIdle[key]) === nxt) return profile.homeIdle[key];
      }
      return null;
    }
    function snapshot(skeleton) {
      var m = {};
      for (var i = 0; i < skeleton.slots.length; i++) {
        var s = skeleton.slots[i];
        var vis = !s.color || s.color.a > 0.05;
        m[s.data.name] = (vis && s.attachment) ? s.attachment.name : null;
      }
      return m;
    }
    function diff(a, b) {
      var d = 0;
      for (var k in a) if (a[k] !== b[k]) d++;
      return d;
    }
    function liveIdle(createState, idle, frames) {
      var ctx = createState(idle);
      if (!ctx || !ctx.state || !ctx.skeleton) return null;
      ctx.skeleton.setToSetupPose();
      try { ctx.state.setAnimation(0, idle, true); } catch (e) { return null; }
      for (var i = 0; i < frames; i++) { ctx.state.update(1 / 60); ctx.state.apply(ctx.skeleton); }
      return ctx;
    }
    if (!profile.idles.length) return profile.motionTargets;
    var WARM = 120; // 预热帧数：idle 的附件键基本都在循环前段，1.2s 足够稳定
    // 1) 章节配对实测：每个 mix 池用开场首段找入场跳变最小的家
    //   （首段 t=0.05 的附件差；正确配对时接近 0，错配是几十到几百的大跳变）
    var openFrag = {};
    Object.keys(profile.mixPools).forEach(function (g) {
      var num = parseInt(g.replace('mix', ''), 10);
      var frags = (profile.mixPools[g] || []).map(function (n) {
        var pm = parseMixName(n);
        return pm ? { n: n, step: pm.step, variant: pm.variant, mod: pm.mod, modN: pm.modN } : null;
      }).filter(Boolean).sort(function (a, b) {
        return (a.step - b.step) || ((a.variant > 0 ? 0 : 1) - (b.variant > 0 ? 0 : 1))
          || ((a.variant > 0 ? a.variant : a.modN) - (b.variant > 0 ? b.variant : b.modN)) || (a.mod - b.mod);
      }).slice(0, 1);
      if (frags.length) openFrag[num] = frags;
    });
    Object.keys(openFrag).forEach(function (k) {
      var num = parseInt(k, 10);
      var anim = openFrag[k][0].n;
      var ph = phaseOf(anim);
      var best = null, bestJump = Infinity;
      for (var q = 0; q < profile.idles.length; q++) {
        var idle = profile.idles[q];
        if (phaseOf(idle) !== ph) continue; // 阶段隔离：家 idle 只在骨架同阶段里找
        var ctx = liveIdle(createState, idle, WARM);
        if (!ctx) continue;
        var before = snapshot(ctx.skeleton);
        var jump;
        try {
          var e = ctx.state.setAnimation(0, anim, false);
          e.mixDuration = 0;
          ctx.state.update(0.05);
          ctx.state.apply(ctx.skeleton);
          jump = diff(snapshot(ctx.skeleton), before);
        } catch (err) { continue; } // 该 idle 所在骨架没有此片段：跳过该候选
        if (jump < bestJump) { bestJump = jump; best = idle; }
      }
      if (best) profile.homeIdle[num] = best;
    });
    // 2) motion 终态实测：从源章的【实测家 idle】接播，结束态归最近的 idle
    //   （阶段骨架：只与同阶段 idle 比对；最小差过大 = 跨阶段桥，目标取下一阶段家）
    var idleSnaps = {};
    for (var q3 = 0; q3 < profile.idles.length; q3++) {
      var ctxI = liveIdle(createState, profile.idles[q3], WARM);
      if (ctxI) idleSnaps[profile.idles[q3]] = snapshot(ctxI.skeleton);
    }
    for (var mi = 0; mi < profile.motions.length; mi++) {
      var m = profile.motions[mi];
      var mm = /^motion(\d+)/.exec(m);
      var home = (profile.homeIdle && profile.homeIdle[parseInt(mm[1], 10)]) || null;
      if (!home) {
        for (var q2 = 0; q2 < profile.idles.length; q2++) {
          if (idleNum(profile.idles[q2]) === parseInt(mm[1], 10)) { home = profile.idles[q2]; break; }
        }
      }
      if (!home) home = profile.idles[0];
      var ctx = liveIdle(createState, home, WARM);
      if (!ctx) continue;
      var dur = 2;
      var cur = ctx.state.getCurrent(0);
      if (cur && cur.animation) dur = cur.animation.duration;
      var end;
      try {
        var e2 = ctx.state.setAnimation(0, m, false);
        e2.mixDuration = 0;
        ctx.state.update(dur + 0.05);
        ctx.state.apply(ctx.skeleton);
        end = snapshot(ctx.skeleton);
      } catch (err) { continue; } // 该骨架没有此 motion：跳过
      var best2 = null, bestD = Infinity;
      for (var idle2 in idleSnaps) {
        if (phaseOf(idle2) !== phaseOf(m)) continue; // 阶段隔离：终态只在同阶段里归
        var d = diff(end, idleSnaps[idle2]);
        if (d < bestD || (d === bestD && best2 && idleNum(idle2) < idleNum(best2))) { bestD = d; best2 = idle2; }
      }
      if (best2 && bestD > CROSS_PHASE_DIST && phaseOrder && phaseOrder.length > 1) {
        // 跨阶段桥（如 dating22 motion1_21 终态差 97）：目标 = 下一阶段的实测家 idle
        var bridgeIdle = nextPhaseIdle(phaseOf(m));
        if (bridgeIdle) {
          profile.motionTargets[m] = bridgeIdle;
          profile.motionReturnDist = profile.motionReturnDist || {};
          profile.motionReturnDist[m] = 999;
          continue;
        }
      }
      profile.motionTargets[m] = best2;
      // 结束态到【源章家 idle】的距离：锁章模式下决定该 motion 能否当章内反应
      // （距离大 = 播完拽回家会闪，宁可不进播放列表）
      profile.motionReturnDist = profile.motionReturnDist || {};
      profile.motionReturnDist[m] = home && idleSnaps[home] ? diff(end, idleSnaps[home]) : 0;
    }
    buildChainNext(profile, createState, snapshot, diff, idleSnaps);
    return profile.motionTargets;
  }

  // ===== 段落链式检测（2026-10 dating12「Stranger Bunny」实测）===============
  // 两代章节模型并存： dating14/21/d22 等段落【锚定家 idle】（起点距家 ≈0，
  // 每步播完回家不闪）；dating12 章1、dating11 章1、dating20 章5/7 的段落是
  // 【连续演出】（相邻段终点→起点差 0~8，但段落起点距家 idle 达 100~300）——
  // 对它们按"每步回 idle"播放，每步边界会闪现别的姿态（用户报的
  // "动画不连贯跳出其他位置的动画"）。
  // 判据（对锚定皮肤零影响）：相邻段 end→start 差 ≤ CHAIN_DIST 且【后段不锚定
  // 家 idle】（起点距家 > CHAIN_DIST，插 idle 必闪）→ chainNext[A]=B，宿主播完
  // A 自动续播 B；否则保持点击步进回 idle。章节的跨章桥 motion 在链式章节里
  // 顺接末段（如 dating12 的 motion1_35 终点=idle2 差 0）。hold/loop 停留段是
  // 官方编排的暂停点，不参与链（宿主回 hold 循环等点击）。
  var CHAIN_DIST = 30;

  function buildChainNext(profile, createState, snapshot, diff, idleSnaps) {
    profile.chainNext = {};
    var idleNum = function (name) { var m = /^idle(\d+)$/.exec(name); return m ? parseInt(m[1], 10) : 0; };
    function st(name, t) {
      var ctx = createState(name);
      if (!ctx || !ctx.state || !ctx.skeleton) return null;
      try {
        ctx.skeleton.setToSetupPose();
        var e = ctx.state.setAnimation(0, name, false);
        e.mixDuration = 0;
        ctx.state.update(t);
        ctx.state.apply(ctx.skeleton);
      } catch (err) { return null; }
      return snapshot(ctx.skeleton);
    }
    function endState(name) {
      var ctx = createState(name);
      if (!ctx || !ctx.state || !ctx.skeleton) return null;
      try {
        ctx.skeleton.setToSetupPose();
        var e = ctx.state.setAnimation(0, name, false);
        e.mixDuration = 0;
        var dur = 2;
        try { dur = ctx.state.getCurrent(0).animation.duration; } catch (err2) { return null; }
        ctx.state.update(dur + 0.05);
        ctx.state.apply(ctx.skeleton);
      } catch (err) { return null; }
      return snapshot(ctx.skeleton);
    }
    function parse(n) {
      var m = /^mix(\d+)_(\d+)(?:_(\d+))?(?:_(long|loop|end)(\d*))?$/.exec(n);
      return m ? { chap: parseInt(m[1], 10), step: parseInt(m[2], 10), variant: m[3] ? parseInt(m[3], 10) : 0,
        mod: m[4] ? ({ long: 1, loop: 2, end: 3 })[m[4]] : 0, modN: m[5] ? parseInt(m[5], 10) : 0 } : null;
    }
    var byChap = {};
    var chapKeys = Object.keys(profile.mixPools).map(function (g) {
      var n = parseInt(String(g).replace('mix', ''), 10);
      return Number.isFinite(n) ? n : null;
    }).filter(function (n) { return n != null; });
    for (var i = 0; i < chapKeys.length; i++) {
      var chap = chapKeys[i];
      var list = (profile.mixPools['mix' + chap] || []).map(function (n) {
        var p = parse(n);
        if (!p) return null;
        // loop 停留段是 hold，不参与链（与播放列表构建的 hold 配对一致）
        return p.mod === 2 ? null : { n: n, step: p.step, variant: p.variant, mod: p.mod, modN: p.modN };
      }).filter(Boolean);
      list.sort(function (a, b) {
        return (a.step - b.step) || ((a.variant > 0 ? 0 : 1) - (b.variant > 0 ? 0 : 1))
          || ((a.variant > 0 ? a.variant : a.modN) - (b.variant > 0 ? b.variant : b.modN)) || (a.mod - b.mod);
      });
      byChap[chap] = list;
    }
    for (var c2 = 0; c2 < chapKeys.length; c2++) {
      var chap2 = chapKeys[c2];
      var home = profile.homeIdle[chap2];
      if (!home || !idleSnaps[home]) continue;
      var homeSnap = idleSnaps[home];
      var list2 = byChap[chap2];
      for (var s = 0; s < list2.length - 1; s++) {
        var A = list2[s].n, B = list2[s + 1].n;
        var endA = endState(A), startB = st(B, 0.02);
        if (!endA || !startB) continue;
        if (diff(endA, startB) <= CHAIN_DIST && diff(startB, homeSnap) > CHAIN_DIST) {
          profile.chainNext[A] = B;
        }
      }
      // 链式章节的跨章桥 motion 顺接末段（末段非锚定时；锚定章节保持点击步进）
      var last = list2[list2.length - 1];
      if (!last) continue;
      var lastStart = st(last.n, 0.02);
      if (!lastStart || diff(lastStart, homeSnap) <= CHAIN_DIST) continue;
      for (var mi = 0; mi < profile.motions.length; mi++) {
        var m = profile.motions[mi];
        var mm = /^motion(\d+)/.exec(m);
        if (!mm || parseInt(mm[1], 10) !== chap2) continue;
        var tgt = profile.motionTargets[m];
        if (!tgt) continue;
        var tgtChap = null;
        for (var key in profile.homeIdle) {
          if (profile.homeIdle[key] === tgt) { tgtChap = parseInt(key, 10); break; }
        }
        if (tgtChap != null && tgtChap !== chap2) {
          profile.chainNext[last.n] = m; // 末段播完自动接跨章桥
        }
      }
    }
  }

  // ===== 整段动画平滑播放 ====================================================
  // 宿主通用的 BD2 track0 播放器（预览 SpinePreview.vue 与壁纸 wallpaper_spine.html
  // 共用单源文件；旧的碧蓝 drag 状态机路径不经此处，不受影响）。
  // opts.cleanSwitch —— BD2 互动整段播放统一走本路径：
  //   1) 不做 setup 姿态/附件重置 —— 表情附件与肢体状态在动作间自然延续
  //      （摸完脸的红晕带进下一段反而更真实），也避免 setToSetupPose 把骨架弹回
  //      绑定姿态造成「一帧抽搐」；
  //   2) ~160ms 交叉淡化 —— 利用 spine AnimationState 原生混合，上一段末帧平滑
  //      溶接进 idle 循环；从 idle 进入 mix 演出、演出之间推进同样有淡化，
  //      整条链路不再有断点（回待机不再硬切跳变）。
  //   淡化时长可用 opts.smoothMs 覆盖（默认 160ms），预览/壁纸两端同步。

  function playFull(layers, name, loop, mixDur, opts) {
    opts = opts || {};
    var started = false;
    for (var i = 0; i < layers.length; i++) {
      var l = layers[i];
      if (!l || !l.skeleton || !l.state || !l.data) continue;
      var exists = false;
      for (var k = 0; k < l.data.animations.length; k++) {
        if (l.data.animations[k].name === name) { exists = true; break; }
      }
      if (!exists) continue;
      if (opts.cleanSwitch) {
        // 原生交叉淡化：不做任何 setup 重置，spine 在 160ms 窗口内平滑混合新旧位姿
        var prev = l.state.getCurrent(0);
        var entry = l.state.setAnimation(0, name, loop);
        entry.mixDuration = opts.smoothMs === undefined ? 0.16 : opts.smoothMs;
        // t=0 预施加：让首帧立即进入新动画起点（避免首帧滞留旧动画）
        l.state.update(0);
        l.state.apply(l.skeleton);
        l.skeleton.updateWorldTransform();
      } else {
        var entry2 = l.state.setAnimation(0, name, loop);
        var cur = l.state.getCurrent(0);
        if (cur && cur.animation && cur.animation.name !== name) {
          entry2.mixDuration = mixDur === undefined ? 0.16 : mixDur;
        }
      }
      started = true;
    }
    return started;
  }

  // ===== 语音挑选 ============================================================
  // cues 两组来源之一：
  //   数组（预览端 voiceStatus.cues）：['_Int_Smile1_1' 等 cue 名]
  //   映射（壁纸端 VOICE_JSON.moods）：{ Smile:[cue,...], Sigh:[...] }
  // moodKeys 按优先级排列，先抽第一组的随机项，全空回退任意 _Int_* cue 再回退任意 cue。

  function cueForMood(cues, moodKeys) {
    if (!cues) return null;
    if (!moodKeys) moodKeys = [];
    if (Object.prototype.toString.call(moodKeys) !== '[object Array]') moodKeys = [moodKeys];
    if (Object.prototype.toString.call(cues) === '[object Array]') {
      var byMood = {};
      for (var i = 0; i < cues.length; i++) {
        var m = /_Int_([A-Za-z]+?)\d*_/.exec(cues[i]);
        if (m) {
          var key = m[1].toLowerCase();
          if (!byMood[key]) byMood[key] = [];
          byMood[key].push(cues[i]);
        }
      }
      cues = byMood;
    }
    var loosePool = [];
    for (var k = 0; k < moodKeys.length; k++) {
      var mk = String(moodKeys[k] || '').toLowerCase();
      if (!mk) continue;
      var direct = null;
      for (var g in cues) {
        if (!Object.prototype.hasOwnProperty.call(cues, g)) continue;
        var gl = g.toLowerCase();
        if (gl === mk) direct = cues[g];
        else if (gl.indexOf(mk) >= 0 || mk.indexOf(gl) >= 0) loosePool = loosePool.concat(cues[g]);
      }
      if (direct && direct.length) {
        return direct[Math.floor(Math.random() * direct.length)] || null;
      }
    }
    if (loosePool.length) {
      return loosePool[Math.floor(Math.random() * loosePool.length)] || null;
    }
    if (!pools.length) {
      var anyInt = [];
      for (var g2 in cues) if (Object.prototype.hasOwnProperty.call(cues, g2)) anyInt = anyInt.concat(cues[g2]);
      if (anyInt.length) return anyInt[Math.floor(Math.random() * anyInt.length)] || null;
    }
    return null;
  }

  function sfxForPool(sfxData, categories, animName) {
    if (!sfxData) return null;
    var custom = sfxData.custom;
    if (animName && custom && custom.length) {
      var lowAnim = String(animName).toLowerCase();
      var exact = [];
      for (var ci = 0; ci < custom.length; ci++) {
        if (custom[ci].toLowerCase().indexOf(lowAnim) >= 0) exact.push(custom[ci]);
      }
      if (exact.length) return exact[Math.floor(Math.random() * exact.length)];
    }
    var pools = sfxData.pools || {};
    var cats = Array.isArray(categories) ? categories : (categories ? [categories] : []);
    for (var i = 0; i < cats.length; i++) {
      var arr = pools[cats[i]];
      if (arr && arr.length) return arr[Math.floor(Math.random() * arr.length)];
    }
    return null;
  }

  // ===== 点击特效 ============================================================
  // 纯 DOM/CSS 实现（预览与 WE 都是 web 环境），按情绪换图案与颜色：
  //   Smile→粉心  Neutral→星尘  Sigh→水滴  Surprise→惊星  Excitement→红心火苗

  var FX_STYLE =
    '@keyframes bd2fx{0%{transform:translate(-50%,-50%) scale(.4);opacity:0}' +
    '12%{opacity:1}100%{transform:translate(calc(-50% + var(--dx)),calc(-50% + var(--dy))) scale(1.25);opacity:0}}' +
    '.bd2-fx-layer{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:9}' +
    '.bd2-fx{position:absolute;left:0;top:0;font-size:20px;line-height:1;' +
    'animation:bd2fx .85s ease-out forwards;text-shadow:0 0 6px rgba(255,255,255,.8);will-change:transform,opacity}';

  var FX_GLYPHS = {
    Smile: '\u2661', Neutral: '\u2727',
    Sigh: '\u{1F4A7}', Surprise: '\u2727', Excitement: '\u2665',
    Negative: '\u2726', Special: '\u2605', Pain: '\u2726', Angry: '\u2726',
  };
  var FX_COLORS = {
    Smile: '#ff8fb3', Neutral: '#ffe9a8', Sigh: '#8fc7ff',
    Surprise: '#ffd76e', Excitement: '#ff6f91',
    Negative: '#b7a6ff', Special: '#ff9ce6', Pain: '#b7a6ff', Angry: '#ff8a8a',
  };

  var styleInjected = false;

  function spawnEffect(host, offsetX, offsetY, mood) {
    if (!host) return;
    if (!styleInjected) {
      var s = document.createElement('style');
      s.textContent = FX_STYLE;
      document.head.appendChild(s);
      styleInjected = true;
    }
    var layer = host.querySelector(':scope > .bd2-fx-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'bd2-fx-layer';
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(layer);
    }
    var glyph = FX_GLYPHS[mood] || FX_GLYPHS.Neutral;
    var color = FX_COLORS[mood] || FX_COLORS.Neutral;
    var count = 5 + Math.floor(Math.random() * 3);
    for (var i = 0; i < count; i++) {
      var el = document.createElement('div');
      el.className = 'bd2-fx';
      el.textContent = glyph;
      el.style.left = offsetX + 'px';
      el.style.top = offsetY + 'px';
      el.style.color = color;
      var ang = Math.random() * Math.PI * 2;
      var rad = 24 + Math.random() * 34;
      el.style.setProperty('--dx', Math.cos(ang) * rad + 'px');
      el.style.setProperty('--dy', (Math.sin(ang) * rad - 30) + 'px');
      el.style.animationDelay = (i % 3) * 60 + 'ms';
      layer.appendChild(el);
    }
    setTimeout(function () {
      while (layer.firstChild) layer.removeChild(layer.firstChild);
    }, 1100);
  }

  // ===== 区域调试层（showHitAreas 开关共用） =================================
  // overlay 由引擎创建并持有；worldToScreen 由宿主注入（各自的 camera 实现不同）。
  // getFrame() 每帧被宿主 render loop 调用前更新一次即可（本文件不自带 rAF）。

  function createOverlay(worldToScreenFn) {
    var cv = document.createElement('canvas');
    cv.className = 'bd2-zone-overlay';
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:8;';
    var ctx = cv.getContext('2d');
    return {
      canvas: cv,
      draw: function (zones, renderer, hostW, hostH, dpr) {
        if (cv.width !== hostW * dpr || cv.height !== hostH * dpr) {
          cv.width = hostW * dpr; cv.height = hostH * dpr;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, hostW, hostH);
        for (var i = 0; i < zones.length; i++) {
          var zone = zones[i];
          for (var k = 0; k < zone.bones.length; k++) {
            var sp = worldToScreenFn(renderer, hostW, hostH, zone.bones[k].worldX, zone.bones[k].worldY);
            if (!sp) continue;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, 16, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(120,200,255,.9)';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.fillStyle = 'rgba(120,200,255,.14)';
            ctx.fill();
            ctx.fillStyle = 'rgba(180,230,255,.95)';
            ctx.font = '11px sans-serif';
            ctx.fillText(zone.label, sp.x + 19, sp.y + 4);
          }
        }
      },
      clear: function () { ctx.clearRect(0, 0, cv.width, cv.height); },
    };
  }

  // ===== Prefab 真实热区与规则控制器（2026-11：illust_dating*.prefab）==========
  // 直接消费 core/bd2_prefab.py 提取的 interact.json（groups + points）：
  //   - 按阶段(group)与道具(tool)过滤热区，实时读取同名 SkeletonUtilityBone 的
  //     worldX/worldY 跟随动画显隐（±4000 之外视为隐藏停车位）；
  //   - 支持点击(touch)、连击(clickMax/clickReset/stopMix)、拖拽跟手变形(drag +
  //     destinations/阈值推进)、长按(longPress)、陀螺仪/横拖(gyro)、兴奋度(gauge)、
  //     隐藏点位解锁(unlocks)、阶段切换(nextStage)与自动皮肤切换(tools[].skin)。
  //   - 与旧版 face/motion/无 interact.json 的皮肤完全正交，共存不冲突。

  var TOOL_LABELS = {
    0: '手', 1: '笔', 2: '按摩棒', 3: '鞭子',
    4: '道具4', 5: '道具5', 6: '道具6', 7: '道具7',
    8: '挤奶器', 9: '牛奶瓶', 10: '乳牛道具', 11: '精油', 12: '按摩贴',
    13: '荧光模式', 14: '倾斜', 15: '蛋糕', 16: '狗狗',
    17: '冰块', 18: '嘴巴', 19: '触手显示', 20: '触手隐藏',
    21: '彩色魔法棒', 22: '半透明魔法棒', 23: '画笔', 24: '画笔',
  };
  var PREFAB_TOOL_OVERRIDES = {
    illust_dating5: { 1: '笔', 2: '按摩棒', 3: '鞭子' },
    illust_dating8: { 2: '按摩棒', 11: '精油', 12: '按摩贴' },
    illust_dating9: { 8: '挤奶器', 9: '牛奶瓶', 10: '乳牛道具' },
    illust_dating10: { 13: '荧光模式' },
    illust_dating12: { 17: '冰块', 18: '嘴巴' },
    illust_dating13: { 15: '蛋糕', 16: '狗狗' },
    illust_dating14: { 19: '触手显示', 20: '触手隐藏' },
    illust_dating16: { 21: '彩色魔法棒', 22: '半透明魔法棒' },
    illust_dating17: { 23: '画笔', 24: '画笔' },
  };
  var PREFAB_MOODS = ['Smile', 'Neutral', 'Sigh', 'Surprise', 'Excitement', 'Negative', 'Special'];

  function toolLabelFor(prefabName, toolId) {
    var ov = PREFAB_TOOL_OVERRIDES[prefabName];
    if (ov && ov[toolId]) return ov[toolId];
    return TOOL_LABELS[toolId] || ('道具' + toolId);
  }

  function createPrefabController(data, host) {
    host = host || {};
    var groups = data.groups || {};
    var points = data.points || [];
    var stageIds = Object.keys(groups).map(Number).filter(Number.isFinite).sort(function (a, b) { return a - b; });
    if (!stageIds.length) {
      var seenG = {};
      for (var pi = 0; pi < points.length; pi++) seenG[points[pi].group] = 1;
      stageIds = Object.keys(seenG).map(Number).sort(function (a, b) { return a - b; });
    }
    var currentStage = stageIds[0] || 1;
    var currentTool = 0;
    var gaugeScore = null;
    var gaugeTimer = null;
    var unlockedUntil = {};   // pointKey -> timestamp ms
    var clickProgress = {};   // uid -> { count, at }
    var clickTimers = {};     // uid -> timer
    var holdResetTimer = null;
    var pendingNextStage = null;
    var pendingLastAnim = null;
    var activeSeqTrack = 0;
    var queuedStage = null;
    var queuedIdle = null;
    var queuedTimer = null;
    var fullPlaying = false;
    var holdUntilStopMix = false;
    var holdStopAnim = null;      // unlock/hold 结束时要播放的收尾动画（如 mix4_22_end）
    var holdDurationMs = 0;       // onComplete 后继续保持该姿势多久（ms）；0=由 clickTimers 自行管理
    var holdUnlockKeys = null;    // 关联的隐藏解锁点 key 列表（在 onComplete 同步刷新过期时间）
    var holdOwnerPoint = null;    // 发起 hold 的点位对象（用于收尾 stopMix 播放）
    var activeDrag = null;
    var activeGyro = null;
    var activeLongPress = null;
    var dragFollow = null;
    var wrappedSkels = new WeakSet();
    var clickHint = null;     // { key, count, max, text }
    var stageSpanCache = {};  // stageId -> { minY, maxY }
    var motionTargets = {};   // animName -> targetGroupId（由宿主注入或实测）

    function getLayers() { return (host.getLayers && host.getLayers()) || []; }
    function isLayerActive(l) { return host.isActiveSkel ? host.isActiveSkel(l) : true; }
    function normStem(name) { return String(name || '').replace(/\.skel$/i, ''); }

    function layerForPoint(pt) {
      var ls = getLayers();
      if (pt && pt.skel) {
        for (var i = 0; i < ls.length; i++) {
          if (ls[i] && ls[i].skeleton && normStem(ls[i].name) === pt.skel) return ls[i];
        }
      }
      for (var j = 0; j < ls.length; j++) {
        if (ls[j] && ls[j].skeleton && isLayerActive(ls[j])) return ls[j];
      }
      return ls.find(function (l) { return l && l.skeleton; }) || null;
    }

    function hasAnimOnLayers(name) {
      var ls = getLayers();
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.data || !l.data.animations) continue;
        for (var k = 0; k < l.data.animations.length; k++) {
          if (l.data.animations[k].name === name) return true;
        }
      }
      return false;
    }

    function animDuration(name) {
      var ls = getLayers();
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.data || !l.data.animations) continue;
        for (var k = 0; k < l.data.animations.length; k++) {
          if (l.data.animations[k].name === name) return l.data.animations[k].duration || 1.5;
        }
      }
      return 1.5;
    }

    function wrapSkeletonTransform(skel) {
      if (!skel || wrappedSkels.has(skel)) return;
      wrappedSkels.add(skel);
      var orig = skel.updateWorldTransform.bind(skel);
      skel.updateWorldTransform = function () {
        orig.apply(this, arguments);
        if (!dragFollow || dragFollow.skeleton !== skel) return;
        var bone = dragFollow.bone;
        var target = { x: dragFollow.targetWorldX, y: dragFollow.targetWorldY };
        var local = bone.parent && bone.parent.worldToLocal ? bone.parent.worldToLocal(target) : target;
        bone.x = local.x;
        bone.y = local.y;
        orig.apply(this, arguments);
      };
    }

    function stageTools(stageNo) {
      var g = groups[String(stageNo)];
      var map = {};
      if (g && Array.isArray(g.tools)) {
        for (var i = 0; i < g.tools.length; i++) map[g.tools[i].id] = 1;
      }
      for (var k = 0; k < points.length; k++) {
        if (points[k].group === stageNo) map[points[k].tool] = 1;
      }
      return Object.keys(map).map(Number).sort(function (a, b) { return a - b; });
    }

    function defaultToolFor(stageNo) {
      var ts = stageTools(stageNo);
      if (ts.indexOf(0) >= 0) return 0;
      return ts.length ? ts[0] : 0;
    }

    function currentIdleName() {
      var g = groups[String(currentStage)];
      return (g && g.idle) || ('idle' + currentStage);
    }

    function applyToolSkin(stageNo, toolId) {
      var g = groups[String(stageNo)];
      var skinName = '';
      if (g && Array.isArray(g.tools)) {
        for (var i = 0; i < g.tools.length; i++) {
          if (g.tools[i].id === toolId && g.tools[i].skin) { skinName = g.tools[i].skin; break; }
        }
        if (!skinName) {
          for (var j = 0; j < g.tools.length; j++) {
            if (g.tools[j].id === 0 && g.tools[j].skin) { skinName = g.tools[j].skin; break; }
          }
        }
      }
      if (!skinName) return;
      var ls = getLayers();
      for (var k = 0; k < ls.length; k++) {
        var l = ls[k];
        if (!l || !l.skeleton || !l.data) continue;
        if (l.data.findSkin && l.data.findSkin(skinName)) {
          try {
            l.skeleton.setSkinByName(skinName);
            l.skeleton.setSlotsToSetupPose();
            l.state.apply(l.skeleton);
          } catch (e) {}
        }
      }
    }

    function stopGaugeTimer() {
      if (gaugeTimer) { clearInterval(gaugeTimer); gaugeTimer = null; }
    }

    function startGaugeFor(stageNo) {
      stopGaugeTimer();
      var g = groups[String(stageNo)];
      var cfg = g && g.gauge;
      if (!cfg || !cfg.on) { gaugeScore = null; return; }
      gaugeScore = cfg.start;
      var rate = Math.abs(cfg.decayPerSec || 0);
      if (rate > 0) {
        gaugeTimer = setInterval(function () {
          if (gaugeScore == null) return;
          if (gaugeScore < cfg.decayMin || gaugeScore > cfg.decayMax) return;
          var next = Math.max(cfg.min, Math.min(cfg.max, Math.round(gaugeScore - rate)));
          if (next !== gaugeScore) {
            gaugeScore = next;
            emitState();
          }
        }, 1000);
      }
    }

    function addGaugeScore(delta) {
      if (gaugeScore == null || !delta) return;
      var g = groups[String(currentStage)];
      var cfg = g && g.gauge;
      if (!cfg) return;
      var next = Math.max(cfg.min, Math.min(cfg.max, Math.round(gaugeScore + delta)));
      if (next !== gaugeScore) {
        gaugeScore = next;
        emitState();
      }
    }

    function isMultiPoseOverlaySkin() {
      if (/^illust_dating(6|11|12|13|14|16|17)\b/i.test(data.prefab || '')) return true;
      var ls = getLayers();
      var skelsWithIdles = 0;
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.skeleton || !l.data) continue;
        var idleCnt = 0;
        for (var k = 0; k < l.data.animations.length; k++) {
          if (/^idle\d+$/i.test(l.data.animations[k].name)) idleCnt++;
        }
        if (idleCnt > 1) return true;
        if (idleCnt === 1) skelsWithIdles++;
      }
      return skelsWithIdles === 1 && stageIds.length > 1;
    }

    function resetPointBones(skel) {
      if (!skel || !skel.bones) return;
      for (var i = 0; i < skel.bones.length; i++) {
        var b = skel.bones[i];
        if (b && b.data && /^point/i.test(b.data.name)) {
          if (b.setToSetupPose) b.setToSetupPose();
        }
      }
    }

    function clearQueuedTransitions() {
      if (queuedTimer) { clearTimeout(queuedTimer); queuedTimer = null; }
      queuedStage = null;
      queuedIdle = null;
    }

    function clearHoldState() {
      if (holdResetTimer) { clearTimeout(holdResetTimer); holdResetTimer = null; }
      holdUntilStopMix = false;
      holdStopAnim = null;
      holdDurationMs = 0;
      holdUnlockKeys = null;
      holdOwnerPoint = null;
    }

    function isHoldChildPoint(pt) {
      return Boolean(
        pt && pt.hidden &&
        holdUntilStopMix &&
        holdUnlockKeys && holdUnlockKeys.indexOf(pt.key) >= 0 &&
        !pt.nextStage &&
        !(pt.motions && pt.motions.length)
      );
    }

    function extendHoldUnlockWindow() {
      if (!holdUnlockKeys || !holdUnlockKeys.length || holdDurationMs <= 0) return;
      var exp = Date.now() + holdDurationMs + 10000;
      for (var i = 0; i < holdUnlockKeys.length; i++) unlockedUntil[holdUnlockKeys[i]] = exp;
    }

    function resetTimersAndTransient() {
      clearHoldState();
      clearQueuedTransitions();
      Object.keys(clickTimers).forEach(function (k) { clearTimeout(clickTimers[k]); });
      clickTimers = {};
      clickProgress = {};
      unlockedUntil = {};
      cancelLongPress(false);
      cancelDrag(false);
      activeGyro = null;
      pendingNextStage = null;
      pendingLastAnim = null;
      activeSeqTrack = 0;
      fullPlaying = false;
      clickHint = null;
    }

    function clearOverlayTrack(mixDur) {
      var ls = getLayers();
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.state) continue;
        try {
          if (mixDur > 0 && l.state.setEmptyAnimation) l.state.setEmptyAnimation(1, mixDur);
          else l.state.clearTrack(1);
        } catch (e) {}
      }
    }

    function playOverlayAnim(animName, loop, mixDur) {
      var ls = getLayers();
      var ok = false;
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.skeleton || !l.state || !l.data) continue;
        var has = false;
        for (var k = 0; k < l.data.animations.length; k++) {
          if (l.data.animations[k].name === animName) { has = true; break; }
        }
        if (!has) continue;
        var entry = l.state.setAnimation(1, animName, !!loop);
        if (entry && mixDur !== undefined) entry.mixDuration = mixDur;
        ok = true;
      }
      return ok;
    }

    function playTrack0(animName, loop, opts) {
      if (host.playFull) return host.playFull(animName, loop, opts);
      return playFull(getLayers(), animName, loop, undefined, opts);
    }

    function setStage(stageNo) {
      if (!groups[String(stageNo)] && stageIds.indexOf(stageNo) < 0) return;
      resetTimersAndTransient();
      currentStage = stageNo;
      currentTool = defaultToolFor(stageNo);
      startGaugeFor(stageNo);
      var ls = getLayers();
      for (var i = 0; i < ls.length; i++) {
        var l = ls[i];
        if (!l || !l.skeleton || !l.state) continue;
        try { l.state.clearTrack(1); } catch (e) {}
        if (l.skeleton.setSlotsToSetupPose) l.skeleton.setSlotsToSetupPose();
        resetPointBones(l.skeleton);
        if (l.state.data) l.state.data.defaultMix = 0;
      }
      applyToolSkin(stageNo, currentTool);
      var idle = currentIdleName();
      if (hasAnimOnLayers(idle)) playTrack0(idle, true, { cleanSwitch: true, smoothMs: 0 });
      emitState();
    }

    function setTool(toolId) {
      if (currentTool === toolId) return;
      cancelDrag(false);
      cancelLongPress(false);
      activeGyro = null;
      currentTool = toolId;
      applyToolSkin(currentStage, toolId);
      emitState();
    }

    function nextStageOf(pt, lastAnim) {
      var mt = lastAnim ? motionTargets[lastAnim] : null;
      if (mt != null && mt !== currentStage) return mt;
      var idx = stageIds.indexOf(currentStage);
      return idx >= 0 && idx + 1 < stageIds.length ? stageIds[idx + 1] : stageIds[0];
    }

    function setMotionTargets(map) {
      motionTargets = map || {};
    }

    function emitState() {
      if (!host.onStateChange) return;
      var ts = stageTools(currentStage);
      host.onStateChange({
        prefab: data.prefab,
        stage: currentStage,
        stages: stageIds.slice(),
        tool: currentTool,
        tools: ts.map(function (id) { return { id: id, label: toolLabelFor(data.prefab, id) }; }),
        idle: currentIdleName(),
        gauge: groups[String(currentStage)] && groups[String(currentStage)].gauge
          ? { score: gaugeScore, min: groups[String(currentStage)].gauge.min, max: groups[String(currentStage)].gauge.max }
          : null,
        clickHint: clickHint ? { count: clickHint.count, max: clickHint.max, text: clickHint.text } : null,
      });
    }

    function isPointUnlocked(pt) {
      if (!pt.hidden) return true;
      var until = unlockedUntil[pt.key];
      return Boolean(until && Date.now() < until);
    }

    function isPointInGauge(pt) {
      if (!pt.gauge || gaugeScore == null) return true;
      return gaugeScore >= pt.gauge.min && gaugeScore <= pt.gauge.max;
    }

    function pointWorldBox(pt) {
      var layer = layerForPoint(pt);
      if (!layer || !layer.skeleton) return null;
      if (!isLayerActive(layer)) return null;
      var sk = layer.skeleton;
      var sx = sk.scaleX || 1;
      var sy = sk.scaleY || 1;
      var w = Math.abs(pt.rect.w * sx);
      var h = Math.abs(pt.rect.h * sy);
      // 陀螺仪点位在部分角色 prefab 里只是 1x1 或 40x40 标记点，放大点击范围方便桌面端横拖
      if (pt.kind === 'gyro' && Math.max(w, h) < 120) {
        w = Math.max(w, 160 * Math.abs(sx));
        h = Math.max(h, 160 * Math.abs(sy));
      }
      var bone = pt.bone ? sk.findBone(pt.bone) : null;
      var cx, cy;
      if (bone) {
        var relX = Math.abs((bone.worldX - sk.x) / sx);
        var relY = Math.abs((bone.worldY - sk.y) / sy);
        if (relX > 3800 || relY > 3800) return null; // 动画停到画外停车位
        var off = pt.boneOffset || { dx: 0, dy: 0 };
        cx = bone.worldX + off.dx * sx;
        cy = bone.worldY + off.dy * sy;
      } else {
        cx = sk.x + (pt.rect.x + pt.rect.w / 2) * sx;
        cy = sk.y + (pt.rect.y + pt.rect.h / 2) * sy;
      }
      return {
        minX: cx - w / 2, maxX: cx + w / 2,
        minY: cy - h / 2, maxY: cy + h / 2,
        cx: cx, cy: cy, w: w, h: h,
        shape: pt.rect.shape || 0,
        layer: layer,
        boneObj: bone,
      };
    }

    function getVisibleZones() {
      var out = [];
      for (var i = 0; i < points.length; i++) {
        var pt = points[i];
        if (pt.group !== currentStage) continue;
        if (pt.tool !== currentTool) continue;
        // 空 gyro 传感器锚点（无任何可播动画且无阶段/好感度/解锁效果）仅用于手机陀螺仪倾角，桌面不显示死框
        if (pt.kind === 'gyro') {
          var hasPlayableGyro = (pt.mix && pt.mix.some(hasAnimOnLayers)) ||
            (pt.motions && pt.motions.some(hasAnimOnLayers)) ||
            pt.nextStage ||
            (pt.unlocks && pt.unlocks.length) ||
            (pt.gauge && pt.gauge.scores && pt.gauge.scores.length);
          if (!hasPlayableGyro) continue;
        }
        if (!isPointUnlocked(pt)) continue;
        if (!isPointInGauge(pt)) continue;
        var box = pointWorldBox(pt);
        if (!box) continue;
        out.push({ point: pt, box: box });
      }
      return out;
    }

    function pointInBox(wx, wy, box) {
      if (wx < box.minX || wx > box.maxX || wy < box.minY || wy > box.maxY) return false;
      if (box.shape === 1) {
        var rx = box.w / 2, ry = box.h / 2;
        if (rx <= 0 || ry <= 0) return false;
        var nx = (wx - box.cx) / rx, ny = (wy - box.cy) / ry;
        return nx * nx + ny * ny <= 1;
      }
      return true;
    }

    function hitTest(wx, wy) {
      var vis = getVisibleZones();
      var hits = [];
      for (var i = 0; i < vis.length; i++) {
        if (pointInBox(wx, wy, vis[i].box)) hits.push(vis[i]);
      }
      if (!hits.length) return null;
      // 栈序：非 gyro 优先于 gyro -> 已解锁的 nextStage 进阶点优先于普通热点 -> 小框优先
      hits.sort(function (a, b) {
        var ga = a.point.kind === 'gyro' ? 1 : 0;
        var gb = b.point.kind === 'gyro' ? 1 : 0;
        if (ga !== gb) return ga - gb;
        var na = a.point.nextStage ? 1 : 0;
        var nb = b.point.nextStage ? 1 : 0;
        if (na !== nb) return nb - na;
        return (a.box.w * a.box.h) - (b.box.w * b.box.h);
      });
      return hits[0];
    }

    function hashPointKey(str) {
      var h = 2166136261;
      var s = String(str || '');
      for (var i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = (h * 16777619) >>> 0;
      }
      return h >>> 0;
    }

    function stageVerticalSpan(stageNo) {
      var k = String(stageNo);
      if (stageSpanCache[k]) return stageSpanCache[k];
      var minY = Infinity, maxY = -Infinity, cnt = 0;
      for (var i = 0; i < points.length; i++) {
        if (points[i].group !== stageNo) continue;
        var b = pointWorldBox(points[i]);
        if (!b) continue;
        if (b.cy < minY) minY = b.cy;
        if (b.cy > maxY) maxY = b.cy;
        cnt++;
      }
      var res = (cnt >= 2 && maxY > minY) ? { minY: minY, maxY: maxY } : null;
      if (res) stageSpanCache[k] = res;
      return res;
    }

    function rotatePool(arr, idx) {
      if (!arr || arr.length <= 1) return arr ? arr.slice() : ['Neutral'];
      var off = idx % arr.length;
      return arr.slice(off).concat(arr.slice(0, off));
    }

    function pointRelY(pt) {
      var span = stageVerticalSpan(currentStage);
      var box = pt ? pointWorldBox(pt) : null;
      return (span && box) ? Math.max(0, Math.min(1, (box.cy - span.minY) / (span.maxY - span.minY))) : 0.5;
    }

    // 通用点位语义情绪映射（不依赖任何角色 ID，自动迁移到未来新角色）：
    // 按 阶段序数 / 交互类型(nextStage/clickMax/gauge/drag/longPress/gyro) / 骨骼垂直部位 / 点位稳定哈希
    // 决定唯一主情绪及回退序列，保证同一部位反馈稳定且随交互进展升温。
    function moodsForPoint(pt, opts) {
      opts = opts || {};
      if (pt && Array.isArray(pt.voiceMoods) && pt.voiceMoods.length) return pt.voiceMoods;
      var sIdx = stageIds.indexOf(currentStage);
      var isLater = sIdx >= 1;
      if (opts.phase === 'motion') {
        return isLater
          ? ['Excitement', 'Special', 'Surprise', 'Smile']
          : ['Surprise', 'Excitement', 'Smile', 'Special'];
      }
      if (pt && pt.nextStage) {
        if (opts.progressRatio != null && opts.progressRatio >= 0.7) {
          return ['Surprise', 'Excitement', 'Special', 'Neutral'];
        }
        return ['Neutral', 'Surprise', 'Smile'];
      }
      if (pt && pt.gauge && pt.gauge.scores && pt.gauge.scores.length) {
        var idx = Math.min(opts.step || 0, pt.gauge.scores.length - 1);
        var sc = Number(pt.gauge.scores[idx]) || 0;
        if (sc < 0) return ['Negative', 'Angry', 'Pain', 'Sigh'];
        if (sc >= 15) return ['Excitement', 'Surprise', 'Smile'];
      }
      var relY = pointRelY(pt);
      var h = hashPointKey(pt && (pt.key || pt.id || 'pt'));
      if (pt && pt.kind === 'drag') {
        return relY >= 0.55
          ? ['Surprise', 'Sigh', 'Negative', 'Neutral']
          : ['Sigh', 'Negative', 'Surprise', 'Neutral'];
      }
      if (pt && pt.longPress) {
        return isLater
          ? ['Excitement', 'Sigh', 'Surprise', 'Special']
          : ['Sigh', 'Surprise', 'Smile', 'Excitement'];
      }
      if (pt && pt.kind === 'gyro') {
        return ['Surprise', 'Negative', 'Sigh'];
      }
      if (pt && pt.clickMax > 1) {
        return (opts.progressRatio != null && opts.progressRatio >= 0.5)
          ? ['Surprise', 'Excitement', 'Sigh']
          : ['Neutral', 'Smile', 'Surprise'];
      }
      if (relY >= 0.72) {
        return rotatePool(isLater ? ['Smile', 'Surprise', 'Neutral'] : ['Smile', 'Neutral', 'Surprise'], h % 2);
      }
      if (relY >= 0.45) {
        return rotatePool(isLater ? ['Excitement', 'Surprise', 'Sigh', 'Special'] : ['Surprise', 'Excitement', 'Sigh', 'Negative'], h);
      }
      if (relY >= 0.25) {
        return rotatePool(isLater ? ['Excitement', 'Surprise', 'Neutral', 'Sigh'] : ['Neutral', 'Surprise', 'Excitement', 'Sigh'], h);
      }
      return rotatePool(isLater ? ['Negative', 'Surprise', 'Sigh', 'Smile'] : ['Neutral', 'Negative', 'Surprise'], h);
    }

    // 通用物理动作音效类别映射（丝袜/衣物摩擦/拍打/电击），与人声独立并行播放
    function sfxCatsForPoint(pt, opts) {
      opts = opts || {};
      if (opts.phase === 'motion') return ['cloth_long', 'swish', 'cloth_soft'];
      if (pt && pt.kind === 'drag') return ['cloth_long', 'swish', 'cloth_short'];
      if (pt && pt.longPress) return ['cloth_long', 'skin_rub', 'cloth_soft'];
      if (pt && pt.clickMax > 1 && pt.nextStage) return ['electric', 'cloth_short'];
      if (pt && pt.clickMax > 1) return ['slap', 'cloth_short', 'wobble'];
      if (pt && pt.kind === 'gyro') return ['swish', 'wobble', 'cloth_short'];
      var relY = pointRelY(pt);
      if (relY < 0.25) return ['cloth_soft', 'cloth_short', 'leather'];
      if (relY >= 0.72) return ['cloth_soft', 'swish'];
      return ['cloth_soft', 'wobble', 'skin_rub', 'cloth_short'];
    }

    function fireFeedback(pt, clientX, clientY, opts) {
      var moodList = moodsForPoint(pt, opts);
      var mood = moodList[0] || 'Neutral';
      if (host.onVoice) {
        host.onVoice(pt ? pt.key : '', mood, {
          moods: moodList,
          phase: (opts && opts.phase) || 'point',
          step: (opts && opts.step) || 0,
        });
      }
      if (host.onSfx) {
        host.onSfx(pt ? pt.key : '', {
          cats: sfxCatsForPoint(pt, opts),
          anim: (opts && opts.anim) || (pt && pt.mix && pt.mix[0]) || '',
          phase: (opts && opts.phase) || 'point',
        });
      }
      if (host.onEffect && clientX != null && clientY != null) host.onEffect(clientX, clientY, mood);
    }

    function applyPointUnlocksAndGauge(pt, scoreIdx) {
      var unlockDurMs = 0;
      if (pt.unlocks && pt.unlocks.length) {
        // 最少保持 3s，方便在动画展开后看清并点击后续隐藏热区；
        // 实际过期时间会在开场动画 onComplete 时再刷新一次，避免开场动画本身吃掉窗口。
        unlockDurMs = Math.max(3000, (pt.unlockDuration || 0) * 1000);
        var exp = Date.now() + unlockDurMs + 10000;
        for (var i = 0; i < pt.unlocks.length; i++) unlockedUntil[pt.unlocks[i]] = exp;
      }
      if (pt.gauge && pt.gauge.scores && pt.gauge.scores.length) {
        var idx = Math.min(scoreIdx || 0, pt.gauge.scores.length - 1);
        addGaugeScore(pt.gauge.scores[idx]);
      }
      return unlockDurMs;
    }

    function playSequence(anims, pt, allowStageAdvance) {
      var seq = (anims || []).filter(hasAnimOnLayers);
      if (!seq.length) {
        if (allowStageAdvance && pt.nextStage) setStage(nextStageOf(pt, null));
        return false;
      }
      if (holdResetTimer) { clearTimeout(holdResetTimer); holdResetTimer = null; }
      clearQueuedTransitions();
      var lastAnim = seq[seq.length - 1];
      var nextStg = (allowStageAdvance && pt.nextStage) ? nextStageOf(pt, lastAnim) : null;
      var hasMotionClip = false;
      for (var mi = 0; mi < seq.length; mi++) {
        if (/^motion/i.test(seq[mi])) { hasMotionClip = true; break; }
      }
      // BD2 真机机制：mix* 一律叠播在 Track 1（保留 Track 0 idle 基底）；
      // 多姿势组共用同骨架的皮肤，连带 motion* 也走 Track 1，避免切 Track 0 时漏出 SetupPose 重影。
      var useOverlayTrack = !hasMotionClip || isMultiPoseOverlaySkin();
      fullPlaying = true;
      pendingLastAnim = lastAnim;
      pendingNextStage = nextStg;
      activeSeqTrack = useOverlayTrack ? 1 : 0;
      if (hasMotionClip && pt) fireFeedback(pt, null, null, { phase: 'motion', anim: lastAnim });

      if (useOverlayTrack) {
        var holdFinal = Boolean(holdUntilStopMix || nextStg != null);
        // 快速连点维持 0.08s 灵敏手感；常规切换与收尾 stopMix 适度放宽混合时长，减少骨架速度突变
        var isRapidTap = Boolean(pt && pt.clickMax > 0 && holdUntilStopMix);
        var mixIn = isRapidTap ? 0.08 : 0.15;
        var ls = getLayers();
        var activeIdle = currentIdleName();
        for (var j = 0; j < ls.length; j++) {
          var l = ls[j];
          if (!l || !l.skeleton || !l.state || !l.data) continue;
          // 确保 Track 0 待机仍在运行（防冷启动未播 idle 时叠播空白）
          if (!l.state.getCurrent(0) && l.data.animations.some(function (a) { return a.name === activeIdle; })) {
            if (l.state.data) l.state.data.defaultMix = 0;
            l.state.setAnimation(0, activeIdle, true);
          }
          if (l.state.data) l.state.data.defaultMix = mixIn;
          var seqForLayer = [];
          for (var si = 0; si < seq.length; si++) {
            for (var a = 0; a < l.data.animations.length; a++) {
              if (l.data.animations[a].name === seq[si]) { seqForLayer.push(seq[si]); break; }
            }
          }
          if (!seqForLayer.length) continue;
          var e0 = l.state.setAnimation(1, seqForLayer[0], false);
          if (e0) e0.mixDuration = mixIn;
          for (var s2 = 1; s2 < seqForLayer.length; s2++) {
            var en = l.state.addAnimation(1, seqForLayer[s2], false, 0);
            if (en) en.mixDuration = mixIn;
          }
          if (!holdFinal && l.state.addEmptyAnimation) {
            // 回落待机的淡出窗口按末段时长夹紧到 [0.12, 0.25]s，兼顾短动画完整性与收尾顺滑度
            var lastDur = animDuration(seqForLayer[seqForLayer.length - 1]);
            var mixOut = Math.max(0.12, Math.min(0.25, lastDur * 0.35));
            l.state.addEmptyAnimation(1, mixOut, 0);
          }
        }
        return true;
      }

      clearOverlayTrack(0.08);
      playTrack0(seq[0], false, { cleanSwitch: true, smoothMs: 0.12 });
      var ls0 = getLayers();
      for (var i = 1; i < seq.length; i++) {
        for (var j0 = 0; j0 < ls0.length; j0++) {
          var l0 = ls0[j0];
          if (!l0 || !l0.skeleton || !l0.data) continue;
          var has = false;
          for (var a0 = 0; a0 < l0.data.animations.length; a0++) {
            if (l0.data.animations[a0].name === seq[i]) { has = true; break; }
          }
          if (has) {
            var e = l0.state.addAnimation(0, seq[i], false, 0);
            if (e) e.mixDuration = 0.12;
          }
        }
      }
      return true;
    }

    function uidOf(pt) { return pt.key + ':' + (pt.go || ''); }

    function triggerTouch(pt, clientX, clientY) {
      var uid = uidOf(pt);
      var mixList = pt.mix || [];
      var motions = pt.motions || [];

      if (pt.clickMax > 0) {
        var now = Date.now();
        // 连点容错窗口：桌面鼠标手速比触屏略慢，至少给 1.5s / 原配置 1.8x
        var resetMs = Math.max(1500, (pt.clickReset || 1) * 1800);
        var prev = clickProgress[uid];
        var count = (prev && now - prev.at <= resetMs) ? prev.count : 0;
        var next = Math.min(count + 1, pt.clickMax);
        var complete = next >= pt.clickMax;
        clickProgress[uid] = { count: complete ? 0 : next, at: now };
        if (clickTimers[uid]) { clearTimeout(clickTimers[uid]); delete clickTimers[uid]; }
        clickHint = {
          key: uid,
          count: next,
          max: pt.clickMax,
          text: complete ? ('连点完成 ' + next + '/' + pt.clickMax) : ('连点 ' + next + '/' + pt.clickMax),
        };
        emitState();
        fireFeedback(pt, clientX, clientY, { step: next - 1, progressRatio: next / pt.clickMax });
        var anim = pt.randomMix
          ? mixList[Math.floor(Math.random() * mixList.length)]
          : mixList[Math.min(next - 1, Math.max(0, mixList.length - 1))];
        var seq = [];
        clearHoldState();
        if (complete && pt.nextStage && motions.length) {
          // 切阶段演出直入 motion*，避免先播 2s 前摇 + 1s stopMix 导致误触打断
          seq = motions.slice();
        } else {
          if (anim) seq.push(anim);
          if (complete) {
            if (pt.stopMix) seq.push(pt.stopMix);
            seq = seq.concat(motions);
          } else {
            holdUntilStopMix = Boolean(pt.stopMix);
          }
        }
        applyPointUnlocksAndGauge(pt, next - 1);
        playSequence(seq, pt, complete);
        if (!complete) {
          clickTimers[uid] = setTimeout(function () {
            delete clickProgress[uid];
            delete clickTimers[uid];
            if (clickHint && clickHint.key === uid) {
              clickHint = null;
              emitState();
            }
            holdUntilStopMix = false;
            if (pt.stopMix && hasAnimOnLayers(pt.stopMix)) {
              playSequence([pt.stopMix], pt, false);
            } else {
              clearOverlayTrack(0.22);
            }
          }, resetMs);
        }
        return;
      }

      if (!pt.randomMix && mixList.length > 1) {
        if (isHoldChildPoint(pt)) extendHoldUnlockWindow();
        else clearHoldState();
        var now2 = Date.now();
        var resetMs2 = Math.max(400, (pt.clickReset || 1.2) * 1000);
        var prev2 = clickProgress[uid];
        var step = (prev2 && now2 - prev2.at <= resetMs2) ? (prev2.count + 1) % mixList.length : 0;
        clickProgress[uid] = { count: step, at: now2 };
        var isEnd = step >= mixList.length - 1;
        fireFeedback(pt, clientX, clientY, { step: step, progressRatio: (step + 1) / mixList.length });
        applyPointUnlocksAndGauge(pt, step);
        var seq2 = [mixList[step]];
        if (isEnd) seq2 = seq2.concat(motions);
        playSequence(seq2, pt, isEnd);
        return;
      }

      if (isHoldChildPoint(pt)) extendHoldUnlockWindow();
      else clearHoldState();
      fireFeedback(pt, clientX, clientY, { step: 0 });
      var chosen = pt.randomMix && mixList.length
        ? mixList[Math.floor(Math.random() * mixList.length)]
        : mixList[0];
      var seq3 = [];
      if (chosen) seq3.push(chosen);
      seq3 = seq3.concat(motions);
      var unlockDurMs = applyPointUnlocksAndGauge(pt, 0);
      // 带有 unlocks（展开隐藏后续热区，如 illust_dating24 的 4_8/4_16/4_22/5_14）的动作：
      // 播完后必须保持末帧姿势等待用户点击后续热区，超时再播 stopMix（或平滑淡出）收回。
      if (unlockDurMs > 0 && chosen && hasAnimOnLayers(chosen) && !motions.length && !pt.nextStage) {
        holdUntilStopMix = true;
        holdStopAnim = (pt.stopMix && hasAnimOnLayers(pt.stopMix)) ? pt.stopMix : null;
        holdDurationMs = unlockDurMs;
        holdUnlockKeys = pt.unlocks.slice();
        holdOwnerPoint = pt;
      }
      playSequence(seq3, pt, true);
    }

    function beginLongPress(pt, clientX, clientY) {
      cancelLongPress(false);
      clearQueuedTransitions();
      var lp = pt.longPress;
      var trimName = function (n) { return String(n || '').trim(); };
      var startAnim = (pt.mix || []).map(trimName).find(hasAnimOnLayers);
      var loopAnim = (lp.loops || []).map(trimName).find(hasAnimOnLayers);
      fullPlaying = false;
      pendingNextStage = null;
      clearHoldState();
      if (startAnim || loopAnim) {
        // BD2 真机机制：长按起始/循环段同属 mix* 叠播，必须在 Track 1 播，保持 Track 0 idle 基底不断
        var ls = getLayers();
        var activeIdle = currentIdleName();
        for (var i = 0; i < ls.length; i++) {
          var l = ls[i];
          if (!l || !l.skeleton || !l.state || !l.data) continue;
          if (!l.state.getCurrent(0) && l.data.animations.some(function (a) { return a.name === activeIdle; })) {
            if (l.state.data) l.state.data.defaultMix = 0;
            l.state.setAnimation(0, activeIdle, true);
          }
          if (l.state.data) l.state.data.defaultMix = 0.08;
          var hasStart = startAnim && l.data.animations.some(function (a) { return a.name === startAnim; });
          var hasLoop = loopAnim && l.data.animations.some(function (a) { return a.name === loopAnim; });
          if (hasStart) {
            var e0 = l.state.setAnimation(1, startAnim, false);
            if (e0) e0.mixDuration = 0.08;
            if (hasLoop) {
              var e1 = l.state.addAnimation(1, loopAnim, true, 0);
              if (e1) e1.mixDuration = 0.08;
            }
          } else if (hasLoop) {
            var el = l.state.setAnimation(1, loopAnim, true);
            if (el) el.mixDuration = 0.08;
          }
        }
      }
      fireFeedback(pt, clientX, clientY);
      var rec = { pt: pt, clientX: clientX, clientY: clientY, timer: null };
      rec.timer = setTimeout(function () {
        if (activeLongPress !== rec) return;
        activeLongPress = null;
        var succ = (lp.successes || []).concat(pt.motions || []).map(trimName).find(hasAnimOnLayers);
        applyPointUnlocksAndGauge(pt, 0);
        if (succ) playSequence([succ], pt, true);
        else if (pt.nextStage) {
          clearOverlayTrack(0);
          setStage(nextStageOf(pt, null));
        } else {
          clearOverlayTrack(0.22);
        }
      }, Math.max(150, (lp.threshold || 1) * 1000));
      activeLongPress = rec;
    }

    function cancelLongPress(fromRelease) {
      var rec = activeLongPress;
      if (!rec) return;
      clearTimeout(rec.timer);
      activeLongPress = null;
      if (!fromRelease) {
        clearOverlayTrack(0.12);
        return;
      }
      var pt = rec.pt;
      var lp = pt.longPress;
      var trimName = function (n) { return String(n || '').trim(); };
      if (lp.type === 1) {
        var shortAnim = (pt.mix || []).map(trimName).find(hasAnimOnLayers);
        applyPointUnlocksAndGauge(pt, 0);
        if (shortAnim) playSequence([shortAnim], pt, false);
        else clearOverlayTrack(0.22);
        return;
      }
      var failAnim = (lp.fails || []).map(trimName).find(hasAnimOnLayers);
      if (failAnim) playSequence([failAnim], pt, false);
      else clearOverlayTrack(0.22);
    }

    function startDragFollow(pt, box) {
      if (!box || !box.boneObj || !box.layer) return;
      wrapSkeletonTransform(box.layer.skeleton);
      dragFollow = {
        skeleton: box.layer.skeleton,
        bone: box.boneObj,
        baseX: box.boneObj.x,
        baseY: box.boneObj.y,
        baseWorldX: box.boneObj.worldX,
        baseWorldY: box.boneObj.worldY,
        targetWorldX: box.boneObj.worldX,
        targetWorldY: box.boneObj.worldY,
      };
    }

    function stopDragFollow() {
      if (!dragFollow) return;
      dragFollow.bone.x = dragFollow.baseX;
      dragFollow.bone.y = dragFollow.baseY;
      dragFollow = null;
    }

    function cancelDrag(fromRelease, wx, wy) {
      var d = activeDrag;
      if (!d) return;
      activeDrag = null;
      stopDragFollow();
      if (!fromRelease || !d.engaged || d.resolved) return;
      var pt = d.pt;
      applyPointUnlocksAndGauge(pt, 0);
      var keepHold = isHoldChildPoint(pt);
      if (keepHold) extendHoldUnlockWindow();
      var rel = (pt.mix || []).slice(1).filter(hasAnimOnLayers);
      if (rel.length) {
        if (keepHold) {
          playSequence([rel[0]], pt, false);
        } else {
          playOverlayAnim(rel[0], false, 0.15);
          var ls = getLayers();
          for (var i = 0; i < ls.length; i++) {
            if (ls[i] && ls[i].state && ls[i].state.addEmptyAnimation) {
              try { ls[i].state.addEmptyAnimation(1, 0.22, 0); } catch (e) {}
            }
          }
        }
      } else if (!keepHold) {
        clearOverlayTrack(0.22);
      } else if (holdResetTimer == null && holdDurationMs > 0) {
        fullPlaying = false;
        pendingLastAnim = null;
        var beginMix = (pt.mix || []).find(hasAnimOnLayers);
        if (beginMix) {
          fullPlaying = true;
          pendingLastAnim = beginMix;
          activeSeqTrack = 1;
        }
      }
    }

    function onDown(wx, wy, clientX, clientY) {
      // 阶段切换演出（nextStage motion*）播放期间锁定热区，防止连点多余点击打断切换
      if (pendingNextStage != null || queuedStage != null) return true;
      var hit = hitTest(wx, wy);
      if (!hit) return false;
      var pt = hit.point;
      if (pt.longPress && pt.longPress.type !== 0) {
        beginLongPress(pt, clientX, clientY);
        return true;
      }
      if (pt.kind === 'drag') {
        activeDrag = {
          pt: pt, box: hit.box,
          startX: clientX, startY: clientY,
          startWx: wx, startWy: wy,
          engaged: false, resolved: false, engagedAt: 0,
        };
        return true;
      }
      if (pt.kind === 'gyro') {
        activeGyro = { pt: pt, startX: clientX, clientY: clientY };
        return true;
      }
      triggerTouch(pt, clientX, clientY);
      return true;
    }

    function fireGyro(g, dirSign) {
      clearHoldState();
      var gpt = g.pt;
      fireFeedback(gpt, g.startX, g.startY);
      var gseq = [].concat(gpt.mix || []);
      var gm = gpt.motions || [];
      if (gm.length) gseq.push(dirSign < 0 ? gm[0] : (gm[1] || gm[0]));
      applyPointUnlocksAndGauge(gpt, 0);
      playSequence(gseq, gpt, true);
    }

    function onMove(wx, wy, clientX, clientY) {
      if (activeGyro) {
        if (Math.hypot(clientX - activeGyro.startX, clientY - activeGyro.startY) >= 28) {
          var g = activeGyro;
          activeGyro = null;
          fireGyro(g, clientX - g.startX);
        }
        return true;
      }
      if (!activeDrag) return false;
      var d = activeDrag;
      var distPx = Math.hypot(clientX - d.startX, clientY - d.startY);
      if (!d.engaged) {
        if (distPx < 10) return true;
        d.engaged = true;
        d.engagedAt = Date.now();
        fireFeedback(d.pt, d.startX, d.startY);
        if (isHoldChildPoint(d.pt)) {
          if (holdResetTimer) { clearTimeout(holdResetTimer); holdResetTimer = null; }
          extendHoldUnlockWindow();
        }
        var beginMix = (d.pt.mix || []).find(hasAnimOnLayers);
        if (beginMix) playOverlayAnim(beginMix, false, 0.15);
        startDragFollow(d.pt, d.box);
      }
      if (dragFollow) {
        dragFollow.targetWorldX = dragFollow.baseWorldX + (wx - d.startWx);
        dragFollow.targetWorldY = dragFollow.baseWorldY + (wy - d.startWy);
      }
      if (!d.resolved) {
        var pt = d.pt;
        var hasMotionOrStage = (pt.motions && pt.motions.some(hasAnimOnLayers)) || pt.nextStage;
        if (hasMotionOrStage) {
          var hitDest = false;
          if (pt.destinations && pt.destinations.length) {
            var sk = d.box.layer.skeleton;
            var sx = sk.scaleX || 1, sy = sk.scaleY || 1;
            for (var i = 0; i < pt.destinations.length; i++) {
              var dst = pt.destinations[i];
              var db = dst.bone ? sk.findBone(dst.bone) : null;
              var dcx = db ? db.worldX : (sk.x + (dst.x + dst.w / 2) * sx);
              var dcy = db ? db.worldY : (sk.y + (dst.y + dst.h / 2) * sy);
              var dw = Math.max(Math.abs(dst.w * sx), 80 * Math.abs(sx));
              var dh = Math.max(Math.abs(dst.h * sy), 80 * Math.abs(sy));
              if (Math.abs(wx - dcx) <= dw / 2 && Math.abs(wy - dcy) <= dh / 2) {
                hitDest = true; break;
              }
            }
          } else if (distPx >= 75 && Date.now() - d.engagedAt >= 100) {
            hitDest = true;
          }
          if (hitDest) {
            d.resolved = true;
            stopDragFollow();
            applyPointUnlocksAndGauge(pt, 0);
            if ((pt.motions || []).some(hasAnimOnLayers)) {
              playSequence(pt.motions || [], pt, true);
            } else if (pt.nextStage) {
              clearOverlayTrack(0);
              setStage(nextStageOf(pt, null));
            } else {
              clearOverlayTrack(0.12);
            }
          }
        }
      }
      return true;
    }

    function onUp(wx, wy) {
      if (activeGyro) {
        var g = activeGyro;
        activeGyro = null;
        fireGyro(g, 1);
        return true;
      }
      if (activeLongPress) { cancelLongPress(true); return true; }
      if (activeDrag) { cancelDrag(true, wx, wy); return true; }
      return false;
    }

    function flushPending() {
      if (queuedTimer) { clearTimeout(queuedTimer); queuedTimer = null; }
      if (queuedStage != null) {
        var target = queuedStage;
        queuedStage = null;
        queuedIdle = null;
        setStage(target);
        return true;
      }
      if (queuedIdle) {
        var idle = queuedIdle;
        queuedIdle = null;
        var ls = getLayers();
        for (var i = 0; i < ls.length; i++) {
          var l = ls[i];
          if (!l || !l.skeleton || !l.state) continue;
          try { l.state.clearTrack(1); } catch (e) {}
          if (l.skeleton.setSlotsToSetupPose) l.skeleton.setSlotsToSetupPose();
          resetPointBones(l.skeleton);
        }
        applyToolSkin(currentStage, currentTool);
        if (hasAnimOnLayers(idle)) playTrack0(idle, true, { cleanSwitch: true, smoothMs: 0.2 });
        return true;
      }
      return false;
    }

    function onComplete(trackIndex, animName) {
      if (!fullPlaying || trackIndex !== activeSeqTrack) return false;
      if (pendingLastAnim && animName !== pendingLastAnim) return false;
      fullPlaying = false;
      pendingLastAnim = null;
      var target = pendingNextStage;
      pendingNextStage = null;
      if (target != null) {
        queuedStage = target;
        if (queuedTimer) clearTimeout(queuedTimer);
        queuedTimer = setTimeout(flushPending, 0);
        return true;
      }
      if (holdUntilStopMix) {
        if (holdDurationMs > 0 && !holdResetTimer) {
          var dur = holdDurationMs;
          var keysNow = holdUnlockKeys;
          if (keysNow) {
            var expNow = Date.now() + dur;
            for (var ki = 0; ki < keysNow.length; ki++) unlockedUntil[keysNow[ki]] = expNow;
          }
          holdResetTimer = setTimeout(function () {
            var stopAnim = holdStopAnim;
            var ownerPt = holdOwnerPoint;
            var keys = holdUnlockKeys;
            clearHoldState();
            if (keys) {
              for (var k2 = 0; k2 < keys.length; k2++) delete unlockedUntil[keys[k2]];
              emitState();
            }
            if (stopAnim && hasAnimOnLayers(stopAnim)) {
              playSequence([stopAnim], ownerPt || null, false);
            } else {
              clearOverlayTrack(0.25);
            }
          }, dur);
        }
        return true;
      }
      // Track 1 序列在播放前已排队 addEmptyAnimation，自动平滑淡回 Track 0 待机，无需重置 Track 0
      if (activeSeqTrack === 1) return true;
      queuedIdle = currentIdleName();
      if (queuedTimer) clearTimeout(queuedTimer);
      queuedTimer = setTimeout(flushPending, 0);
      return true;
    }

    function getOverlayItems(boxToScreenFn, cw, ch) {
      var vis = getVisibleZones();
      var items = [];
      for (var i = 0; i < vis.length; i++) {
        var pt = vis[i].point;
        var b = vis[i].box;
        var proj = boxToScreenFn(b, cw, ch);
        if (!proj || !proj.style) continue;
        var subKind = pt.longPress ? 'longpress' : (pt.kind || 'touch');
        var glyph = subKind === 'longpress' ? '◉' : (subKind === 'drag' ? '⇄' : (subKind === 'gyro' ? '◈' : '✦'));
        var actionTag = pt.nextStage
          ? '进阶'
          : (subKind === 'longpress'
            ? '长按'
            : (subKind === 'drag' ? '滑动' : (subKind === 'gyro' ? '晃动' : (pt.clickMax ? '连点×' + pt.clickMax : '轻触'))));
        items.push({
          key: uidOf(pt),
          glyph: glyph,
          label: actionTag + ' ' + pt.id,
          kind: pt.kind,
          subKind: subKind,
          shape: b.shape,
          style: Object.assign({}, proj.style, b.shape === 1 ? { borderRadius: '999px' } : null),
        });
      }
      return items;
    }

    function dispose() {
      stopGaugeTimer();
      resetTimersAndTransient();
    }

    return {
      init: function () { setStage(stageIds[0] || 1); },
      setStage: setStage,
      setTool: setTool,
      flushPending: flushPending,
      setMotionTargets: setMotionTargets,
      getStage: function () { return currentStage; },
      getStages: function () { return stageIds.slice(); },
      getTool: function () { return currentTool; },
      getTools: function () {
        return stageTools(currentStage).map(function (id) { return { id: id, label: toolLabelFor(data.prefab, id) }; });
      },
      getGauge: function () {
        var g = groups[String(currentStage)];
        return (g && g.gauge) ? { score: gaugeScore, min: g.gauge.min, max: g.gauge.max } : null;
      },
      getVisibleZones: getVisibleZones,
      getOverlayItems: getOverlayItems,
      onDown: onDown,
      onMove: onMove,
      onUp: onUp,
      onComplete: onComplete,
      dispose: dispose,
    };
  }

  window.BD2Interact = {
    VERSION: 'v12-20261219', // 便于确认页面加载的引擎版本（调试 HUD 会显示）
    detect: detect,
    computeMotionTargets: computeMotionTargets,
    createPrefabController: createPrefabController,
    buildZones: buildZones,
    boxOf: boxOf,
    classify: classify,
    decide: decide,
    advanceAuto: advanceAuto,
    resetMix: resetMix,
    playFull: playFull,
    cueForMood: cueForMood,
    sfxForPool: sfxForPool,
    spawnEffect: spawnEffect,
    createOverlay: createOverlay,
    ZONES_DEFS: ZONE_DEFS,
  };
})();
