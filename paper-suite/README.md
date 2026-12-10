# Paper Suite

一个 Zotero 插件，装进去就有三样东西：

| 功能 | 位置 | 需要联网吗 |
| --- | --- | --- |
| **Category** 列——每条文献所在的分类路径，按方法/应用着色 | 条目列表表头右键 · 勾选 `Category` | 不需要 |
| **文献地图**——引用网络 / 语义聚类 / 时间×分类 / 地理分布 / 自动分析 | 工具菜单 · `文献地图` | 部分需要（拉取 OpenCitations 引用数据） |
| **Relevance** 列——每条文献与你**自己那篇论文**的相关度打分 | 条目右键 · `Paper Suite` | **需要**，用自己的 API |

它原来是他三个独立插件（`collection-tags`、`litmap`、`relevance-column`），现在合成一个 `.xpi`。合并的原因很实际：三个插件都在同一个 Zotero 里注册列、抢同一个右键菜单，分开装要维护三份版本号和三次升级。

## 安装

1. 下载 `paper-suite-<版本>.xpi`
2. Zotero → 工具 → 插件 → 齿轮 → **Install Add-on From File…**
3. 重启 Zotero

> 如果你的 Zotero 里还装着老的 `collection-tags` / `litmap` / `relevance-column`，**先禁用它们**。它们和新插件注册同一个列列名，同时启用会出现两列或报错。

装完在条目列表里应该直接看到 `Category` 和 `Relevance` 两列。看不到就右键表头勾选。

## Relevance：接你自己的 API

插件包里**不含任何 API 地址、密钥或作者自己的论文**——那些都在你本机填。

### 两种打分方式

| | **1 · 决策模型（默认）** | 2 · 直接问模型 |
| --- | --- | --- |
| 模型做什么 | 只给 5 个档位的**概率** | 直接给一个 0–100 整数 |
| 分数怎么来 | 代码算概率加权期望 `Σ(pᵢ×vᵢ)`，再归一化到 0–100 | 模型说什么就是什么 |
| confidence | 由同一分布推导，**只作门槛**（低于 0.5 标「待定」，分数不可采信） | 没有 |
| rubric | 冻结在插件里，sha256 写进每条记录，可追溯 | 写在提示词里 |
| 需要什么 | TypeSafe System One 接口（官方 `api.typesafe.ai` 国内容易连不上，走中转） | 任何 OpenAI 兼容接口 |

**默认是决策模型**，因为只有它同时给出「分多少」和「这个分有多可信」。直接问模型只是给没有 Jev 账号的人的降级选项，那条路径的分数在 tooltip 里会明确标「无概率分布，不可与 Jev 分数直接比较」，列上还有一个小 `d` 角标。

### 配置

任意条目 → 右键 → `Paper Suite` → **`设置 API…`**。

**先选打分方式**（输入 `1` 或 `2`），然后按分支填：

决策模型（1）：

| 项 | 说明 | 默认 |
| --- | --- | --- |
| Jev 地址 | System One 的 host，**不含 `/systemone`** | `https://api.302ai.cn/typesafeai/v1` |
| Jev Key | 只存本机 | — |
| Jev 模型名 | 通常 `jev-latest` | `jev-latest` |
| confidence 门槛 | 低于它标「待定」。**是 gate，不是乘数**，不参与分数计算 | `0.5` |

直接问模型（2）：

| 项 | 说明 |
| --- | --- |
| API 地址 | OpenAI 兼容 base URL，**以 `/v1` 结尾**（`https://api.deepseek.com/v1`、`http://127.0.0.1:11434/v1`） |
| API Key | 只存本机，留空 = 不修改 |
| 模型名 | `gpt-4o-mini`、`deepseek-chat`、`qwen2.5-72b-instruct` |

两种方式共用一个 **「我的论文（基准）」**：你论文的标题 + 摘要 + 核心贡献。这是整个功能的锚点——写得越具体，分数越有意义（研究对象、时空范围、方法、要回答的问题）。

内置 rubric 是**领域中立**的五级：

```
0-无关  与基准论文的研究对象、区域或方法无交集
1-边缘  同学科大领域但问题或对象不同
2-一般  主题相关但区域、指标或数据不同
3-重要  同一研究问题或同类方法，应引用
4-核心  同问题同区域同指标，必须直接比较
```

不写死任何具体领域，领域信息由你的 baseline 提供。

### 导入我的论文（标记 Cite）

`Paper Suite` → **`导入我的论文（标记 Cite）`**，选你的稿件（`.md` / `.txt` / `.tex` / `.bib`）。

它做两件事：

1. **标记 Cite**——抽出稿件参考文献里的 DOI 和标题，跟库内条目匹配，命中的标上 `cited`。这是**字符串匹配，不是让模型判断**：同一份稿子跑两次结果完全一致，不花钱，而且会告诉你匹配了几条、按 DOI 还是按标题。
2. **提取基准论文**——识别标题和摘要填进「我的论文（基准）」。如果你已经有基准论文，会先问是否覆盖。

第一次用建议先跑这个：有了 Cite 和 baseline，再打分才有意义。

匹配规则（可以照着核对结果）：

- DOI：`10.xxxx/...` 正则提取，规范化（去 `https://doi.org/` 前缀、小写、去尾部标点）后精确比较
- 标题：小写、标点转空格、压空白，取**前 60 字符**在参考文献区块里做子串查找。短于 60 字符的标题整条比
- 参考文献区块：从 `参考文献` / `References` / `Bibliography` 标题开始；找不到标题就用全文后 40%

为什么不做 AI 意图识别：「这条文献是否在我的参考文献里」是事实，不是判断。模型来做会有两个毛病——不可复现（同样输入两次可能不同），以及把「列在参考文献里」和「正文真的用它支撑了论点」混为一谈。后者才需要模型，而且它输出的是**角色**（背景/方法/对照/反驳）而不是真假。

### 单元格长什么样

```
已引用：  88.8  c0.64 Cite★
未引用：   9   c0.70      ★
```

| 元素 | 含义 |
| --- | --- |
| `88.8` | 与本文的相关度 0–100（≥60 绿、≥40 琥珀、其余灰） |
| 虚线边框 | 置信度没过门槛 → 「待定」，这个分数不可采信 |
| `c0.64` | confidence，**只作门槛，不乘进分数** |
| `Cite` | 该文献已出现在本文参考文献中 |
| 红色 `★` | 图例：这列的数字是「相对**我那篇论文**」的相关度，不是文献之间的互相关。有分数就画 |
| 右上角小 `d` | 这条是「直接问模型」打的分，没有概率分布，不可与 Jev 分数比较 |

鼠标悬停分数气泡可以看到完整依据：confidence、是否待定、引用状态、打分来源、以及概率分布/理由。

### 打分

两种入口，都会**自动跳过已处理的条目**：

| 菜单项 | 范围 |
| --- | --- |
| `评分选中文献（N 篇）` | 只在中间列表里选中的条目 |
| `批量评分当前列表（跳过已处理）` | 当前列表里的**全部**条目（你正打开的 collection / 搜索结果 / 整个库） |

批量模式开始前会先算一遍账并弹确认框：

```
当前列表 共 412 篇。
已处理、将跳过：404 篇
本次需要调用：8 篇

预计 5–10 分钟，费用由你自己的 API Key 承担。
开始？
```

如果全部已处理，直接提示「全部已处理，无需重复调用接口」，不会花一分钱。

**「已处理」的判定**：
- 分数存在，且记录的基准论文和你现在的「我的论文」一致 → 跳过
- 分数存在，但基准论文**改过**（hash 不同）→ 重算（旧分数回答的不是现在这个问题）
- 从旧 CSV 导入、没有 hash 的记录 → 视为已处理，不重算（避免把他已经付过钱的结果再跑一遍）

想强制全部重算：先 `清除相关度分数`，再跑批量。

**断点续跑**：每处理 5 条就落盘一次。中途关掉 Zotero 或崩溃，下次再跑批量只会处理剩下的，不会重复付费。失败条目会在结束时汇总，再跑一次就只重试它们。

- 逐条调用，有进度窗口
- 分数 0–100，鼠标悬停分数气泡能看到模型给的理由
- 结果存在 `<Zotero 数据目录>/paper-suite/relevance.json`

### 状态与排错

`Paper Suite` → `状态…` 会显示当前配置和已评分数，以及分数文件路径。

API 报错会直接弹出可读提示（401 认证失败 / 404 地址不对 / 429 限流 / 5xx 服务端）。详细日志在 `<数据目录>/paper-suite/relevance.log`。

## 数据与日志位置

全部在 Zotero 数据目录下的 `paper-suite/`：

```
<Zotero 数据目录>/paper-suite/
├── relevance.json      # 打分结果，可备份/可手改
├── relevance.log
├── collection-tags.log
└── litmap.log
```

数据目录的查看方式：Zotero → 设置 → 高级 → 文件和文件夹 → 数据存储位置。

## 迁移旧的 paper-relevance 分数

如果你之前用 `paper-relevance` skill 跑过一批分数（形如 `scores_*.csv`），不必重算：

```powershell
python tools/import_csv.py <scores.csv> --data-dir "<Zotero 数据目录>"
```

它把 `score_normalized` / `confidence` / `decision` / `already_cited` 压成一条
reason 写进 `relevance.json`，和已有记录按 item key 合并（CSV 优先）。`--dry-run`
可以只看会导入多少条。

## 兼容性

- Zotero 7.0 – 10.x
- Windows / macOS / Linux（`getPathSeparator` 之类都走 `nsIFile`，没有硬编码路径）

## 已知限制

- **Relevance 只看标题 + 摘要**。摘要缺失时会在 prompt 里标注，分数可信度下降。没有 PDF 全文解析——那需要另一套东西，并且会让每次打分贵一个数量级。
- **文献地图的引用网络**只统计「两端都在库内」的配对，库外引用不可见，所以「度数」低估真实影响力。
- **语义地图**是 TF-IDF 二维投影，是描述性布局，不是引用关系。
- **地理分布**靠标题/笔记里的地名匹配，只写在正文里的研究区域会漏。
- 分类（Category）是人工判断的产物，同一篇归方法还是归应用本身有弹性。

## 开发

```powershell
# 源码在 src/，构建脚本把它们合并成一个 bootstrap.js 再打包
./build.ps1
```

```
paper-suite/
├── src/
│   ├── collection-tags.js   # Category 列
│   ├── litmap.js            # 文献地图（含内嵌 HTML 模板）
│   └── relevance.js         # API 打分
├── build.ps1                # 合并 + 打包
├── chrome/content/icons/
└── tools/mock_api.py        # 本地 mock 接口，用来验证打分链路
```

**为什么要合并而不是直接拼**：三个模块各自独立写过，顶层共享 `PLUGIN_ID`、`LOG_PATH`、`log`、`registered`、`pollTimer` 这些名字。直接拼会 `Identifier 'X' has already been declared`，整个 bootstrap 静默失败、所有列一起消失。`build.ps1` 给每个模块套一层 IIFE，互相隔离；合并入口再逐个调 `startup`/`shutdown`，一个模块抛错不影响另外两个。

**验证打分链路**（不需要真 key）：

```powershell
# 1. 起 mock 接口
python tools/mock_api.py

# 2. 把 prefs 指向它，或者在插件里把 API 地址填 http://127.0.0.1:8931/v1

# 3. 在 <数据目录>/paper-suite/ 放一个 selftest.flag 空文件，重启 Zotero
#    插件会对库里第一条文献打一次分，结果写进 relevance.log
```

## 踩过的坑（改代码前请读）

1. **`OS.Path` / `PathUtils` 在插件 bootstrap 作用域里不一定可见**。用它们拼路径会 `ReferenceError`，被 try/catch 吞掉后表现为「日志和分数静默写不出来」，看起来像插件没启动。统一用 `Zotero.File.pathToFile()` + `nsIFile.append()`。
2. **往 `profile/extensions/` 丢 xpi 不会自动安装**。Zotero 只认 `extensions.json` 里的条目；手改那个文件还可能触发重写，把别的插件条目丢掉。走「工具 → 插件」安装。
3. **打包不要用 `Compress-Archive`**，它在 Windows 上写反斜杠做 zip 条目分隔符，`nsIZipReader.getEntry` 按正斜杠查，会找不到文件。`build.ps1` 手工 `CreateEntry` 并统一转正斜杠。
4. **列标题必须是 ASCII**。非 ASCII 的 `label` 会被 Zotero 弄成乱码，用 `Relevance` / `Category`，单元格内容可以是中文。
5. **`renderCell` 的 data 已经剥掉了排序键**。`dataProvider` 返回 `"<排序键>|<显示>|<载荷>"`，renderCell 收到的是 `"<显示>|<载荷>"`。
6. **`const` 有 TDZ**：`renderCell` 里如果在声明之前用某个 `const`，整列渲染抛错变空白。

## 版本

- **2.0.0** — 三个插件合并；Relevance 改为调用户自己的 API（不再读作者本机 CSV）；所有路径改到数据目录。
- 之前：`collection-tags` 23.3.2 / `litmap` 1.0.0 / `relevance-column` 1.0.1
