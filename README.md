# 棕色尘埃2立绘壁纸工坊（browndust2-wallpaper）

《棕色尘埃2》（Brown Dust 2）国际服立绘提取与 Wallpaper Engine 动态壁纸工具。从官方 CDN 下载并提取 Spine 4.1 动态立绘、静态立绘与互动语音，在本地界面中预览与调校构图后导出为 Wallpaper Engine 网页壁纸。

## 基本功能

- **图鉴管理**：直连官方 CDN 目录自动同步最新角色、服装与官方头像，并可选结合 GameKee（`zsca2/role`）补充简体中文名称；支持中文全拼与首字母检索。
- **四类资源获取**：支持主立绘、约会立绘（含多阶段骨架与多场景背景切换）、尊爵立绘、Ultimate 技能演出（Spine 4.1）以及静态大图按需下载与本地解包。
- **动态预览与互动**：还原点击部位反应、表情切换、多阶段章节演出、动作音效（SFX）与互动语音播放，支持 16:9 画布缩放、人物旋转、偏移调整与多套壁纸预设保存。
- **背景与超分**：支持取色 / 莫奈 / 毛玻璃等多种背景样式，内置外扩图工作流与 Waifu2x / Real-CUGAN / Real-ESRGAN 本地 GPU 超分放大。
- **壁纸导出**：一键生成并应用到 Wallpaper Engine，支持缩放、偏移、帧率、互动/语音开关、预设切换等原生侧边栏属性，自动截取预览构图作为壁纸封面。

## 快速开始

### 环境要求

- Windows 10 / 11（需要 WebView2 运行时，Win11 通常自带）
- Python 3.10+
- Node.js 18+

### 启动（源码版）

```bat
:: 1. 安装 Python 依赖
pip install -r requirements.txt

:: 2. 安装前端依赖（start_dev.bat 也会在缺失时自动执行）
cd frontend && npm install && cd ..

:: 3. 一键启动（默认后端 8860 / 前端 5180 / 桌面窗口）
start_dev.bat
```

- 关闭应用窗口后启动器会自动清理后端与 Vite 进程；也可执行 `python scripts/start_dev.py --stop` 手动关闭。
- 打包桌面版可执行 `python scripts/build_pack.py`（产物位于 `dist/browndust2-wallpaper/`，内置后端 8872 / 静态前端 5190）。

## 第三方开源代码与协议

### 参考项目与集成工具

| 项目 / 工具 | 用途 | 开源协议 |
|---|---|---|
| [azurlane-dynamic-wallpaper](https://github.com/sxc4real/azurlane-dynamic-wallpaper) | 本项目基础插件化框架与导出模板来源 | 同作者衍生项目 |
| [Jelosus2/ReDustX](https://github.com/Jelosus2/ReDustX) | Unity Addressables `catalog_alpha.json` 解码逻辑参考 | MIT |
| [vgmstream](https://github.com/vgmstream/vgmstream) | 官方 FEV+FSB5 语音包解码（需自备放入 `tools/vgmstream/`） | 宽松自定义开源协议（Permissive，ISC-like） |
| [nihui/realcugan-ncnn-vulkan](https://github.com/nihui/realcugan-ncnn-vulkan) | 本地 Real-CUGAN Vulkan 超分引擎 | MIT |
| [nihui/waifu2x-ncnn-vulkan](https://github.com/nihui/waifu2x-ncnn-vulkan) | 本地 Waifu2x Vulkan 超分引擎 | MIT |
| [xinntao/Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) | 本地 Real-ESRGAN 超分引擎与模型 | BSD-3-Clause |
| [EsotericSoftware/spine-runtimes](https://github.com/EsotericSoftware/spine-runtimes) | Spine 4.1 WebGL 渲染运行时（`spine-webgl`） | Spine Runtimes License Agreement |

### 核心依赖库

- **Python**：`pywebview`（BSD-3-Clause）、`UnityPy`（MIT）、`Pillow`（MIT-CMU）、`requests`（Apache-2.0）、`protobuf`（BSD-3-Clause）、`pypinyin`（MIT）
- **前端**：`Vue` / `Vue Router` / `Naive UI`（MIT）

## 免责声明

- 本工具仅作为个人学习、桌面预览与 Wallpaper Engine 壁纸制作用途，仓库不内置、不传播任何游戏版权素材。
- 所有提取的立绘、骨骼动画、语音与音效版权均归《棕色尘埃2》开发商与发行商（GAMFS N / NEOWIZ）所有，请遵守游戏服务条款，勿用于商业用途。
