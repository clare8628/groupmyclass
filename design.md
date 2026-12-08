# Design System — Japanese Warm Minimalism & Editorial

> 來源分析：`https://webapps.clare8628.workers.dev/`（Clare App Hub）

---

## 1. 整體氛圍與設計語言（Visual Theme & Atmosphere）

- **設計風格**：**日系溫潤極簡編輯風（Japanese Warm Minimalism & Editorial）**。
- **核心特質**：
  - **和紙基調（Washi Light Palette）**：以溫潤米白和紙色 `#FBF9F5` 為畫布底色，取代刺眼純白，營造沉靜、易讀的紙本編輯質感。
  - **墨色層級（Sumi Ink Hierarchy）**：文字採用暖深墨色 `#22201E` 與暖灰階層，避免冷硬純黑。
  - **日系傳統點綴色**：以**陶橘／茜色（Terracotta）**作為核心品牌與互動主色，搭配**抹茶綠（Matcha）**、**和青（Indigo）**與**砂金（Gold）**進行語意與分類區隔。
  - **和風墨夜模式（Sumi Ink Yoru Dark Mode）**：深色模式（`[data-theme="dark"]`）採溫潤深炭黑 `#161514` 與暖米白文字 `#F3EFEB`，保有和風溫潤感。
  - **氛圍細節**：頁面頂部搭配極淡陶橘徑向光暈（`radial-gradient(circle at 50% -20%, rgba(192, 108, 76, 0.05) 0%, transparent 70%)`）、雜誌刊頭式 Header、日系印章風品牌標誌（Inkan / Seal Badge），以及襯線標題＋無襯線內文＋等寬數據的三字體混排。

---

## 2. 色彩系統（Color Palette & Semantic Tokens）

### 淺色模式（`:root` — Washi Light）

| 語意角色 | CSS 變數 | 色值 | 使用情境 |
| :--- | :--- | :--- | :--- |
| 畫布背景 | `--bg-canvas` | `#FBF9F5` | 全頁背景底色（和紙米白） |
| 卡片表面 | `--bg-card` | `#FFFFFF` | 卡片、彈窗、啟用中頁籤、輸入框底色 |
| 次要表面 | `--bg-card-subtle` | `#F6F3EC` | 標籤底、空狀態區塊、圖示底框、表頭 |
| 懸停表面 | `--bg-surface-hover` | `#EFECE3` | 互動元件 hover / 切換選中底色 |
| 彈窗遮罩 | `--bg-dialog-overlay` | `rgba(34, 32, 30, 0.45)` | Modal 背景遮罩（搭配 `blur(4px)`） |
| 主文字 | `--text-main` | `#22201E` | 標題、主要內文（暖深墨色） |
| 次文字 | `--text-muted` | `#66625D` | 描述文字、次要說明、未啟用頁籤 |
| 弱文字 | `--text-faint` | `#99938B` | 網址、版本號、副標、placeholder |
| 反白文字 | `--text-inverse` | `#FFFFFF` | 主按鈕、印章、Toast 文字 |
| **主強調色（陶橘）** | `--color-terracotta` | `#C06C4C` | 主按鈕、印章、分類左線、active tab、focus ring（hover `#AA5A3C`） |
| **主強調淡色** | `--color-terracotta-soft` | `#F9EFE9` | 陶橘色標籤與強調區塊淡底 |
| **輔色（抹茶綠）** | `--color-matcha` / `-soft` | `#5E7761` / `#EEF3EE` | 正向／生活分類標籤、進度條 |
| **輔色（和青）** | `--color-indigo` / `-soft` | `#4B6C7B` / `#EDF3F5` | 工作／資訊分類標籤、進度條 |
| **輔色（砂金）** | `--color-gold` / `-soft` | `#B59359` / `#F8F4EB` | 釘選星號、排行亮點標記 |
| **危險／警示色** | `--color-danger` / `-soft` | `#B33939` / `#FBF0F0` | 刪除按鈕、必填星號（hover `#922828`） |
| 細邊框 | `--border-light` | `#E8E3D9` | 卡片、分隔線、輸入框預設邊框 |
| 懸停邊框 | `--border-hover` | `#D4CDBC` | hover 時加深的暖灰邊框 |

### 深色模式（`[data-theme="dark"]` — Sumi Ink Yoru）

| 語意角色 | CSS 變數 | 色值 |
| :--- | :--- | :--- |
| 背景階層 | `--bg-canvas` / `--bg-card` / `--bg-card-subtle` / `--bg-surface-hover` | `#161514` / `#201E1C` / `#292724` / `#33302C` |
| 彈窗遮罩 | `--bg-dialog-overlay` | `rgba(0, 0, 0, 0.75)` |
| 文字階層 | `--text-main` / `--text-muted` / `--text-faint` / `--text-inverse` | `#F3EFEB` / `#B3ADA5` / `#7E776F` / `#161514` |
| 陶橘（主色） | `--color-terracotta` / `--color-terracotta-soft` | `#D87F60` / `#38241D` |
| 抹茶（輔色） | `--color-matcha` / `--color-matcha-soft` | `#76957B` / `#202D22` |
| 和青（輔色） | `--color-indigo` / `--color-indigo-soft` | `#62889A` / `#1B2930` |
| 砂金（輔色） | `--color-gold` / `--color-gold-soft` | `#CCA76B` / `#322A1E` |
| 邊框階層 | `--border-light` / `--border-hover` | `#34302C` / `#48443E` |

---

## 3. 字體系統（Typography）

透過 Google Fonts 載入三套字體並明確分工：

- **襯線體（標題與編輯感）**：`--font-serif: 'Noto Serif TC', serif`（400, 600, 700）
- **無襯線體（UI 與內文）**：`--font-sans: 'Plus Jakarta Sans', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`（300–700）
- **等寬體（數據、網址、版本徽章）**：`--font-mono: 'JetBrains Mono', monospace`（400, 500）

### 字級與排印階層

| 元件 | 字體 | Size | Weight | Line-height | Letter-spacing |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 品牌主標 `.brand-title` | Serif | `26px` | `700` | `1.2` | `-0.01em` |
| 品牌印章 `.brand-stamp` | Serif | `19px` | `700` | `1` | `1px` |
| 分類區塊標題 / 彈窗標題 | Serif | `20px` | `700` | `1.3` | — |
| 統計大數值 `.stat-box-num` / `.metric-value` | Mono | `22px` / `20px` | `700` / `600` | `1.2` | — |
| 卡片標題 `.card-title` | Sans | `16px` | `600` | `1.3` | — |
| 全域內文 `body` | Sans | `15px` | `400` | `1.6` | — |
| 頁尾引語 `.footer-note` | Serif (italic) | `14px` | `400` | `1.5` | — |
| 按鈕 / 輸入框 | Sans | `13.5px` | `500` / `400` | `1.4` | — |
| 卡片描述 / 頁籤 / 副標 | Sans | `13px` | `400` / `500` | `1.5` | `0.02em` (副標) |
| 指標標籤 `.metric-label` | Sans | `12px` | `400` | `1.3` | `0.03em` (uppercase) |
| 網址 / 點擊數標籤 | Mono | `11.5px` | `400` | `1.3` | — |
| 版本徽章 / 範圍標籤 | Mono / Sans | `11px` | `600` / `500` | `1.4` | `0.04em` |

---

## 4. 空間與版面結構（Layout & Spacing）

- **主容器（`.app-container`）**：`max-width: 1240px`，水平置中，`padding: 32px 28px 60px`，`min-height: 100vh`，垂直 flex。
- **雜誌刊頭式 Header（`.editorial-header`）**：
  - `margin-bottom: 32px`，`padding-bottom: 24px`，底部 `1px solid var(--border-light)`。
  - 頂部列（`.header-top`）：左右對齊（品牌印章＋標題在左、操作按鈕與主題切換在右），`gap: 20px`，`margin-bottom: 24px`。
- **統計摘要列（`.metrics-bar`）**：水平 flex 卡片列，`padding: 14px 22px`，`margin-bottom: 22px`，項目間以 `1px × 32px` 垂直細線（`.metric-divider`, `margin: 0 18px`）分隔。
- **控制列（`.controls-bar`）**：`display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap`（左側搜尋框 `min-width: 240px; max-width: 380px`，中間分類 tabs `gap: 6px`，右側檢視模式切換群組）。
- **分類畫廊（`.gallery-container`）**：垂直 flex，`gap: 38px`。
  - 單一分類區塊（`.category-section`）：`gap: 16px`。
  - 分類標題（`.section-header`）：左側 `3px solid var(--color-terracotta)`，`padding-left: 12px`。
- **卡片網格（`.cards-grid`）**：`display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 18px`。
- **卡片內部（`.app-card`）**：`padding: 20px`，垂直 flex `justify-content: space-between`；底部 `.card-footer` 以 `1px dashed var(--border-light)` 與 `padding-top: 12px` 區隔元資料與操作鈕。
- **頁尾（`.editorial-footer`）**：`margin-top: auto; padding-top: 48px; border-top: 1px solid var(--border-light); text-align: center`。

---

## 5. 形狀、層次與動效（Shape, Elevation & Motion）

### 圓角規格（Border Radius）
- `--radius-sm: 6px`：印章、按鈕、輸入框、頁籤、卡片圖示框、Toast
- `--radius-md: 10px`：卡片、指標列、統計區塊
- `--radius-lg: 16px`：Modal 彈窗
- `--radius-full: 9999px`：膠囊徽章、計數 pill、進度條、色票點

### 陰影層級（Shadows — 淺色使用暖灰基底 `rgba(42, 38, 33, ...)`）
- `--shadow-sm`：`0 2px 6px rgba(42, 38, 33, 0.03)`（深色：`0 2px 6px rgba(0, 0, 0, 0.3)`）
- `--shadow-card`：`0 4px 16px rgba(42, 38, 33, 0.05), 0 1px 3px rgba(42, 38, 33, 0.02)`
- `--shadow-hover`：`0 10px 28px rgba(42, 38, 33, 0.09), 0 2px 6px rgba(42, 38, 33, 0.04)`
- `--shadow-modal`：`0 24px 60px rgba(34, 32, 30, 0.18), 0 6px 18px rgba(34, 32, 30, 0.08)`

### 動效與過場（Transitions & Keyframes）
- `--transition-fast`：`0.18s cubic-bezier(0.16, 1, 0.3, 1)`
- `--transition-normal`：`0.28s cubic-bezier(0.16, 1, 0.3, 1)`
- 進場動畫：`fadeIn`、`slideUp`（Modal）、`slideInRight`（Toast）。
- 毛玻璃效果僅用於 `<dialog>::backdrop`（`backdrop-filter: blur(4px)`）。

---

## 6. 關鍵元件與微互動規範（Components & Micro-interactions）

1. **品牌印章（`.brand-stamp`）**：`44×44px` 陶橘色圓角方塊，hover 時輕微傾斜放大（`transform: rotate(-3deg) scale(1.04)`）。
2. **按鈕系統**：
   - `.btn-primary`：陶橘底白字，hover 時 `translateY(-1px)`、底色加深至 `#AA5A3C` 並帶柔和陶橘陰影。
   - `.btn-outline` / `.icon-button`（`38×38px`）：白底細框，hover 轉 `--bg-card-subtle` 並微上浮 `translateY(-1px)`。
   - 語言切換按鈕（`.lang-toggle-btn`）：等寬字體，hover 轉陶橘邊框與淡陶橘底。
3. **搜尋框與輸入框**：高 `40px`，預設 `1px solid var(--border-light)`；focus 時邊框轉 `--color-terracotta` 並加上 `0 0 0 3px rgba(192, 108, 76, 0.12)` 外光暈。
4. **分類頁籤（`.tab-btn`）**：預設透明無框；hover 轉 `--bg-card-subtle`；`.active` 轉白底卡片＋陶橘文字＋細框與 `--shadow-sm`。
5. **內容卡片（`.app-card`）**：
   - 頂部預設 `3px` 強調色條（`::after`）。
   - hover 時上浮 `translateY(-3px)`、陰影擴展至 `--shadow-hover`、頂部色條增厚至 `4px`、右下角次要操作按鈕從 `opacity: 0.4` 淡入至 `1`。
   - 內文描述最多兩行截斷（`-webkit-line-clamp: 2`）。
   - 拖曳排序狀態：`.dragging` 降低透明度並加虛線框，目標落點以 `4px` 陶橘側邊線標示。
6. **彈窗（`<dialog>`）**：依用途分為表單彈窗（`540px`）、數據統計彈窗（`720px`）、確認彈窗（`420px`），圓角 `16px`。
7. **Toast 通知**：固定於視窗右下角（`bottom: 28px; right: 28px`），深墨底反白字，右側滑入。

---

## 7. 響應式設計（Responsive Breakpoints）

主要斷點為 `@media (max-width: 768px)`：
- 主容器 `.app-container` 內距縮小為 `20px 16px 40px`。
- `.header-top`、`.controls-bar`、`.form-row` 與按鈕群組改為垂直堆疊（`flex-direction: column`）。
- 搜尋框 `.search-wrap` 展開為 `max-width: 100%`。
- 卡片網格 `.cards-grid` 改為單欄（`grid-template-columns: 1fr`）。
- 彈窗 `.modal-dialog` 寬度調整為 `95vw`。
