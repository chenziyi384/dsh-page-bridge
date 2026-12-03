# dsh-page-bridge

把你**正在看的那一页网页**接进 DSH（DeepSeek Harness）：模型能读页面正文，也能按你的指令点击、填写、滚动、跳转。（学习通写作业，直接说在edge上做题）

浏览器扩展 + 本机接收端 + 一个 `page_bridge` 工具，全部只走 `127.0.0.1`，不出网、不上传任何数据。

> 0.2.5 起支持**操作**（点击 / 填表 / 滚动 / 跳转）；早期的 1.1.0 只能读。

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| 读页面 | 每 5 秒把当前标签页的标题、网址、正文推给本机 `127.0.0.1:8765` |
| 点击 | 按 CSS 选择器或页面上看得见的文字点击；同名元素可用 `index` 或 `leftmost` 定位 |
| 填表 | 往输入框里输入文字 |
| 其他动作 | 按键、滚动、跳转、后退、刷新、悬停、下拉选择 |
| 先看再点 | `find` 列出候选（元素、文字、坐标、class），再决定点哪个 |

## 它不做什么

- **只操作你当前可见的那个标签页**：切到后台既不推数据，也不接指令
- 不替你登录，不读 cookie，不绕过验证码
- 除 `127.0.0.1:8765` 外不发任何请求
- 不代你提交表单——「提交」「付款」这类动作始终留给用户自己点

---

## 安装

### 1. 装 DSH 插件（接收端）

```bash
plugin_manager install_bundle target="file:<tgz 绝对路径>"
```

装完**重启应用**。启动后本机监听 `http://127.0.0.1:8765`；可用环境变量 `PAGE_BRIDGE_PORT` 改端口（扩展里的地址要同步改）。

### 2. 装浏览器扩展（Edge / Chrome 同一套）

1. 打开 `edge://extensions`（或 `chrome://extensions`），开启「开发人员模式」
2. 点「加载解压缩的扩展」，选本仓库的 **`extension/`** 目录
3. 随便打开一个网页，等 5 秒

扩展只往本机发数据：`host_permissions` 里只有 `<all_urls>`（读页面）和 `127.0.0.1:8765`（回传）。

装好后页面右下角会出现小徽标，写着版本号和「已推送到 DSH」。

### 3. 验证

```
page_bridge status     # 服务在跑吗、收到过几页、待领指令几条
page_bridge latest     # 读最新一页正文
```

---

## 工具 `page_bridge`

| action | 作用 |
|---|---|
| `status` | 服务状态、收过几页、待领指令几条 |
| `list` | 最近 20 个页面的标题 / 网址 / 字数 / 时间 |
| `read` | 按 `match`（网址或标题片段）读某一页，找不到则退回最新页 |
| `latest` | 读最新一页正文（`max_chars` 控制长度，默认 8000） |
| `act` | 执行操作，见下表 |

`act` 支持的 op：

| op | 参数 | 说明 |
|---|---|---|
| `click` | `target` / `selector` / `index` / `leftmost` | 点击元素 |
| `type` | `target` + `text` | 往输入框输入 |
| `key` | `text`（如 `Enter`） | 按键 |
| `scroll` | `text`（`up` / `down`）+ `times` | 滚动 |
| `goto` | `text`（网址） | 跳转 |
| `back` / `reload` / `hover` | — | 后退 / 刷新 / 悬停 |
| `select` | `target` + `text` | 下拉选择 |
| `find` | `target` 或 `selector` | 只列候选，不动页面 |

例子：

```
page_bridge act op=find target=登录
page_bridge act op=click selector=".answerBg span" index=2
page_bridge act op=type target=搜索框 text="dsh page bridge"
```

---

## 常见问题

**act 一直超时？**

1. 确认扩展是 2.x（`edge://extensions` 卡片上能看到版本号）；
2. 升级后要**刷新一次网页**——旧页面里跑的仍是旧脚本；
3. 目标标签保持在前台，切到后台就不接指令。

**读得到、点不了？**

老版本（1.1.0）只有读能力，升级到 2.x。

**端口被占用？**

设 `PAGE_BRIDGE_PORT` 换端口，同时改 `extension/background.js` 里的 BASE 地址。

---

## 目录结构

```
dsh-page-bridge/
├─ extension/          # 浏览器扩展（manifest v3）
│  ├─ manifest.json
│  ├─ background.js
│  └─ content.js
├─ lib/                # DSH 插件本体（Node）
│  ├─ index.js
│  ├─ core.mjs
│  └─ server.mjs
├─ cordis.patch.yml    # DSH 插件挂载配置
└─ package.json
```

## 许可

MIT
