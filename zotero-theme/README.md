# Zotero Theme — 壁纸与界面自定义

给 Zotero 桌面端加一张壁纸，并把界面配色变成可随意修改的 CSS 变量。

**纯 `userChrome.css`，不装插件、不改 Zotero 本体、不需要任何外部工具。**

![效果预览](preview.png)

## 效果

- 壁纸铺满整个窗口背景
- 条目列表 / 分类树 / 工具栏半透出壁纸，深色文字依然清晰
- 选中行保持醒目蓝色，不影响辨认
- 换配色只需改几个 CSS 变量；换壁纸只需替换一张图

## 适用环境

| 项目 | 说明 |
|---|---|
| 已验证 | Zotero 10.0.8 / Windows 11 |
| 原理依赖 | Zotero 7+ 的 `--material-*` CSS 变量；旧版可能需微调 |
| 生成脚本 | 需要 Python + Pillow（`pip install Pillow`）；**直接用附带的 `wallpaper.jpg` 不需要 Python** |

## 一键安装（Windows，推荐）

先**完全退出 Zotero**（Zotero 退出时会重写 `prefs.js`，开着改会被覆盖），然后在 PowerShell 里：

```powershell
cd zotero-theme
.\install.ps1

# 有多个 profile、或想指定目录：
.\install.ps1 -ProfileDir "C:\Users\<你>\AppData\Roaming\Zotero\Zotero\Profiles\xxxx.default"
```

脚本会自动：找到 profile → 把 `userChrome.css` 和 `wallpaper.jpg` 复制到 `chrome/` →
把 `toolkit.legacyUserProfileCustomizations.stylesheets` 设为 `true`（若原本是 `false` 则改为 `true`）
→ 提示重启。重复运行可用来刷新主题文件。

非 Windows，或想自己控制每一步，走下面的手动方式。

---

## 手动安装（3 步）

### 1. 找到 Zotero 配置文件目录

Zotero → **编辑 → 设置 → 高级 → 文件和文件夹 → 打开配置文件夹**

常见路径：`%APPDATA%\Zotero\Zotero\Profiles\<随机串>.default`

### 2. 放文件

在配置目录下新建 `chrome\` 文件夹（已有则跳过），把这两个文件放进去：

```
<profile>/chrome/userChrome.css
<profile>/chrome/wallpaper.jpg
```

### 3. 开启自定义样式表

> ⚠️ **先完全退出 Zotero 再改**，否则 Zotero 退出时会用内存里的配置覆盖你的修改。

在配置目录的 `prefs.js` 末尾加一行：

```js
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
```

更稳妥的做法：在 Zotero 的**配置编辑器**（设置 → 高级 → 配置编辑器）里搜索
`toolkit.legacyUserProfileCustomizations.stylesheets` 并设为 `true`，不会被覆盖。

重新启动 Zotero 即生效。

## 换壁纸

把任意图片覆盖成 `chrome/wallpaper.jpg`，重启 Zotero。

想用别的文件名，改 `userChrome.css` 里的：

```css
background-image: url("wallpaper.jpg") !important;
```

**建议用低对比、高明度的图**——界面文字是深色的，图太花会伤可读性。

可选：重新生成一张柔和壁纸（改脚本顶部的四个 `c1..c4` 颜色即可换风格）：

```bash
python make_wallpaper.py
python make_wallpaper.py --out "C:/path/to/profile/chrome/wallpaper.jpg"
```

## 自定义配色

`userChrome.css` 里覆盖了 Zotero 的这些变量，改数值即可整体换肤：

| 变量 | 作用 | 当前值 |
|---|---|---|
| `--color-background` / `--material-background` | 主内容背景 | `rgba(255,255,255,0.62)` |
| `--color-sidepane` / `--material-sidepane` | 左侧分类树 | `rgba(255,255,255,0.48)` |
| `--color-toolbar` / `--material-toolbar` | 工具栏 | `rgba(255,255,255,0.34)` |
| `--color-tabbar` / `--material-tabbar` | 标签栏 | `rgba(255,255,255,0.34)` |
| `--color-stripe` / `--material-stripe` | 条目交替条纹 | `rgba(255,255,255,0.22)` |
| `--selected-item-background` | 选中行 | `rgba(64,114,229,0.72)` |

数值越接近 `1` 越不透明、越接近原版；调到 `0` 就是完全透出壁纸。

## 卸载 / 还原

1. 删除 `chrome/userChrome.css` 和 `chrome/wallpaper.jpg`
2. 把 `prefs.js` 里那行改回 `false`（或直接删掉该行）
3. 重启 Zotero

## 原理

Zotero 10 用 `:root` 上的 CSS 变量画背景（`--material-background`、`--color-stripe`、
`--material-sidepane` 等），并且带 `!important`。直接给元素盖 `background-color`
会被这些变量挡回去——这就是很多人改 `userChrome.css` 觉得"没生效"的原因。
正确做法是**覆盖变量本身**：把变量改成半透明，`window` 上的壁纸就能从各面板透出来。

注意：这不是"窗口透明"。窗口底色仍不透明，你也看不到桌面；
要做到那一步需要 Mica For Everyone / DWMBlurGlass 之类的系统级工具，本主题不涉及。

## 已知限制

- 深色模式下 Zotero 的变量值不同，本主题按浅色模式调的
- 不同 Zotero 版本的变量名可能变化（脚本来源：`app/omni.ja` →
  `chrome/content/zotero-platform/win/zotero.css`）
- 极窄窗口下壁纸按 `cover` 裁切，属正常行为
