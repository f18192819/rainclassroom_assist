# 荷塘雨课堂 AI 助手 (Rain Classroom AI Assistant)

[![Manifest V3](https://img.shields.io/badge/Extension-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](manifest.json)
[![Version](https://img.shields.io/badge/Version-1.3.1-6366F1)](manifest.json)
[![Chrome & Edge](https://img.shields.io/badge/Chrome%20%2F%20Edge-116%2B-34A853)](manifest.json)

一款面向 **雨课堂（`*.yuketang.cn`）** 网页端的 Chromium 浏览器扩展（Manifest V3，支持 **Chrome 116+** 与 **Microsoft Edge 116+**），提供 **课堂 PPT 自动跟踪与题目响铃提醒**、**多模态大模型 AI 辅助答题** 以及 **独立本地课堂麦克风录音（支持断点缓存与自动保存 WAV）** 功能。

> **免责声明**：本项目仅用于技术学习、课堂防漏题提醒与线下课堂录音复习等辅助场景。使用前请遵守所在学校及课程的相关规定，因不当使用产生的任何后果均由使用者自行承担。

---

## 核心功能

### 1. 课堂 PPT 跟踪与防漏题提醒
- **自动翻页跟随**：开启监控后，自动监测雨课堂时间线更新并跟随最新 PPT 页面；若后台唤醒或教师连续翻页时存在未作答的题目页，将优先定位到未完成的题目。
- **题目响铃提醒**：检测到有效题目并就绪后发出提示音，支持在插件弹窗中独立开关，避免专注记笔记或切换窗口时错过随堂测验。
- **后台保活机制**：通过 `chrome.alarms`、`chrome.power` 与标签页防自动丢弃（`autoDiscardable: false`）尽可能减少标签页切换或后台静默导致的漏检。

### 2. AI 多模态自动识别与辅助答题
- **多题型支持**：支持识别并填答 **选择题（单选 / 多选）**、**填空题（单空 / 多空）** 与 **主观题**。
- **图文联合理解**：在后台自动抓取当前题图（转为 Base64 Data URL，单图上限 8 MB）并结合页面提取的题干文本与选项列表，发送至 OpenAI 兼容的 `/chat/completions` 接口。
- **倒计时阈值控制**：内置可调的 **自动提交阈值（5s – 60s，默认 20s）**。若题目存在倒计时且剩余时间大于阈值，会提前请求 AI 准备答案并等待，待倒计时进入阈值后自动填答并提交；提交后持续校验页面确认状态。
- **纯 API Key 配置**：支持任意兼容 OpenAI Chat Completions 协议的服务端（可自定义 `API Base URL` 与模型名），所有配置仅保存在本地浏览器 `chrome.storage.local`。
- **实时运行日志**：弹窗内置最近 50 条运行日志，直观展示题型识别、取图耗时、模型响应耗时与提交确认状态，支持一键清空。

### 3. 独立课堂麦克风录音
- **完全独立运行**：与雨课堂监控 / 自动答题开关互不影响，**无需配置 API Key** 即可单独使用。
- **后台无感录制**：基于 Manifest V3 `offscreen` 文档与 `AudioWorklet`，录制系统默认麦克风为 **24 kHz、16 位单声道 PCM WAV**（每小时约 173 MB），关闭插件弹窗或设置页不会中断录音，扩展图标实时显示红色 `REC` 角标。
- **自动定时与导出**：单次最长录制 **2 小时 30 分钟（150 分钟）**，到达上限或手动点击「结束并保存录音」后自动导出至 Chrome 默认下载目录，文件名形如 `课堂录音_2026-11-06_09-30-00.wav`（同名自动追加序号）。
- **本地分段缓存与断电恢复**：每 5 秒将音频片段写入本机 `IndexedDB`，避免整节课音频持续占用内存；仅在 Chrome 确认下载完成后才会清理缓存。若下载失败或浏览器意外退出，可在「麦克风授权 / 恢复录音」页面重新下载已暂存的音频（意外中断可能丢失最后几秒尚未写入的片段）。
- **隐私安全**：音频全程仅在本机采集、暂存和导出，**不会上传至任何 AI 或远程服务器**。

---

## 环境要求与浏览器兼容性

| 浏览器 | 支持情况 | 说明 |
| --- | --- | --- |
| **Google Chrome 116+** | ✅ 完全支持 | 推荐环境，支持全部自动答题与本地录音功能 |
| **Microsoft Edge 116+** | ✅ 支持 | 同属 Chromium 内核，无需修改代码，直接在 `edge://extensions/` 加载即可 |
| **其他 Chromium 116+ 浏览器** | ✅ 理论支持 | 如 Brave、Arc 等支持 Manifest V3 `offscreen` 与 `AudioWorklet` 的浏览器 |
| **Mozilla Firefox** | ❌ 暂不支持 | 扩展依赖 Chromium 专属的 `offscreen`、`power` 与 `service_worker` 机制，暂未适配 Firefox |

- **AI 接口（仅自动答题需要）**：任意兼容 OpenAI `/chat/completions` 格式的 API Key；强烈推荐使用 **支持视觉理解的多模态模型**（如 `GLM-4.6V`、`Qwen-VL`、`GPT-4o` 等），因为雨课堂多数题干与公式以 PPT 图像呈现。

---

## 安装步骤

1. 克隆本仓库或点击右上角 `Code -> Download ZIP` 并解压到本地目录：
   ```bash
   git clone https://github.com/f18192819/rainclassroom_assist.git
   ```
2. 打开 Chrome 或 Edge 浏览器，在地址栏输入并访问扩展管理页：
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
3. 打开 **开发者模式 / 开发人员模式（Developer mode）**。
4. 点击 **加载已解压的扩展程序 / 加载解压缩的扩展（Load unpacked）**，选择本项目根目录（包含 `manifest.json` 的文件夹）。
5. 建议在浏览器右上角扩展列表中将 **雨课堂 AI 助手** 固定（Pin）到工具栏，方便随时查看状态与日志。

---

## 使用指南

### 配置并开启雨课堂监控
1. 点击工具栏中的扩展图标打开弹窗，填写以下配置：
   | 配置项 | 说明 | 默认值 |
   | --- | --- | --- |
   | **API Key** | 大模型服务商提供的密钥（必填） | 空 |
   | **API Base URL** | 兼容 OpenAI 协议的接口基址（将自动拼接 `/chat/completions`） | `https://llmapi.paratera.com/v1/` |
   | **模型名称** | 目标多模态模型名称 | `DeepSeek-V4.1-Flash-1017` |
   | **自动提交阈值** | 题目倒计时剩余多少秒时触发自动填答与提交（`5s` – `60s`） | `20s` |
   | **题目响铃提醒** | 识别到新题目并就绪时是否播放提示音 | 开启 |
2. 点击 **保存设置**。
3. 打开雨课堂网页端（`*.yuketang.cn`）并进入正在进行的课堂页面（如已有打开的页面，首次安装或重载扩展后请刷新页面）。
4. 打开插件弹窗，开启右上角主开关，状态变为 **✅ 监控运行中** 即可开始工作。

### 使用课堂麦克风录音
1. 点击插件弹窗中的 **开始录音**。
2. **首次使用**会自动打开「课堂录音设置」页面，点击 **授权并检测麦克风** 并在浏览器弹窗中允许麦克风权限。
3. 回到插件弹窗再次点击 **开始录音**，弹窗将开始计时且图标显示 `REC`。
4. 课程结束后点击 **结束并保存录音**（或等待达到 150 分钟自动停止），WAV 文件会自动保存到 Chrome 默认下载目录，可通过弹窗中的 **查看下载** 快速定位。
5. 若遇到下载失败或浏览器异常退出，点击弹窗中的 **麦克风授权 / 恢复录音**，在「恢复未保存的录音」列表中重新下载暂存音频。

---

## 项目结构

```text
.
├── manifest.json            # Chrome 扩展清单（Manifest V3）
├── background/
│   └── background.js        # Service Worker：题图下载、LLM API 调用与后台监控保活
├── content/
│   └── content.js           # 注入雨课堂页面：PPT 跟随、题目识别、自动填答与提交
├── popup/
│   ├── popup.html           # 插件弹窗结构
│   ├── popup.css            # 插件弹窗样式
│   └── popup.js             # 配置管理、监控开关与实时日志展示
├── recording/
│   ├── background.js        # 录音后台协调、角标状态与下载完成核验
│   ├── offscreen.html       # Offscreen 录音后台承载页
│   ├── offscreen.js         # 麦克风采集、分段落盘、自动时限与导出逻辑
│   ├── pcm-worklet.js       # AudioWorklet：24 kHz 16-bit 单声道 PCM 采样切分
│   ├── storage.js           # IndexedDB 分段存储与 WAV 文件头封装
│   ├── popup.js             # 弹窗录音控制面板与计时显示
│   ├── settings.html        # 麦克风授权与中断恢复页面
│   ├── settings.js          # 权限检测与暂存录音重试下载逻辑
│   └── settings.css         # 录音设置页样式
└── icons/                   # 扩展图标（16 / 48 / 128 px）
```

---

## 权限说明

为实现后台监控、自定义 API 请求与离线录音功能，扩展申请了以下权限：

| 权限 | 用途说明 |
| --- | --- |
| `activeTab` / `tabs` | 定位已打开的雨课堂标签页并发送监控心跳，避免标签页被浏览器自动休眠丢弃 |
| `storage` | 在本地 `chrome.storage.local` 持久化保存 API 配置、开关状态、运行日志与录音状态 |
| `alarms` / `power` | 维持 Service Worker 定期唤醒、录音 150 分钟自动截止闹钟，以及监控期间防止系统休眠 |
| `offscreen` | 在插件弹窗关闭后，通过独立 Offscreen 文档持续采集麦克风音频 |
| `downloads` | 录音完成后将生成的 WAV 文件自动保存至 Chrome 默认下载列表 |
| `unlimitedStorage` | 为长达 2.5 小时的本地 IndexedDB 录音分段缓存提供空间保障 |
| `host_permissions` (`*://*.yuketang.cn/*`, `http://*/*`, `https://*/*`) | 注入雨课堂课堂页、拉取题图以及请求用户自定义的任意 OpenAI 兼容接口地址 |

---

## 注意事项

- **更新扩展后请刷新页面**：在 `chrome://extensions/` 或 `edge://extensions/` 中点击重新加载扩展后，请刷新已打开的雨课堂标签页，确保内容脚本正常重新挂载。
- **Edge 睡眠标签页提示**：若在 Microsoft Edge 中开启了“效率模式 / 睡眠标签页”，建议将 `yuketang.cn` 加入「永不将这些网站置于睡眠状态」，避免后台长时间监控被节流。
- **录音期间保持浏览器运行**：请保持浏览器运行并避免电脑休眠；关闭浏览器、禁用或重载扩展会中断录音。恢复暂存录音前请勿清除扩展数据或卸载扩展。
- **密钥与数据安全**：`API Key` 仅保存在本地浏览器存储中，只会被发送到您自行配置的 `API Base URL`；切勿将包含真实密钥的文件提交到公开代码仓库。
