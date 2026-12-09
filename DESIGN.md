---
version: alpha
name: Baize Folio
description: "White folio sheets laid on a deep green baize table. A Regular-weight display serif names everything — screens, people, items, figures — and a quiet grotesk describes it. The interface owns only two inks, one indigo for links and one near-black for the single filled key; all other colour lives inside flat poster-hued covers, pictures and portraits."
colors:
  baize: "#0E3B2C"
  baize-deep: "#0A2E22"
  baize-lift: "#15493A"
  on-baize: "#FFFFFF"
  on-baize-2: "#A9C4B7"
  on-baize-3: "#6E9483"
  baize-hairline: "rgba(255,255,255,0.13)"
  baize-chip: "rgba(255,255,255,0.09)"
  sheet: "#FFFFFF"
  wash: "#F4F2EC"
  hairline: "#E9E7E1"
  ink: "#17171A"
  ink-2: "#5E6064"
  ink-3: "#9A9CA1"
  link: "#3B36D9"
  key: "#1B1B1F"
  poster:
    orange: "#F2681C"
    rust: "#C9500F"
    yellow: "#F6C32C"
    cobalt: "#2457E6"
    cream: "#F4EEDD"
    pink: "#F2A7B8"
    rose: "#E8527A"
    plum: "#4B2A63"
    leaf: "#1F7A4D"
    mint: "#BFE3D0"
    night: "#12231C"
rounded:
  bar: 4px
  cover: 6px
  well: 10px
  picture: 12px
  card: 18px
  sheet: 28px
  full: 9999px
---

# Design System: Baize Folio (Glint V1 · Android)

All dimensions in the nine baseline sections below are iOS points (1pt = 1dp on Android); the front matter writes lengths as px (1px = 1dp). Baize Folio is the baseline; the project overrides below are normative for Glint V1.

## Project Overrides (Glint V1 · Android)

> **Normative.** The four rules below and the brand/Android red lines that follow are binding for Glint V1 on Android. Where they conflict with the nine Baize Folio sections above, these overrides win. The nine sections are retained verbatim from the Baize Folio source; every `pt` in them maps 1:1 to Android `dp`, and every `px` in the front matter maps 1:1 to `dp`.

### PO-1 · Android 中文字体覆盖策略与编译期禁粗体硬锁

- **内嵌衬线字体**：UI 的衬线角色（屏幕标题、书名、人名、台呢上的大数字）内嵌 **思源宋体 Regular**（Source Han Serif SC Regular）动态子集，字库 = `GB2312 ~6700 常用汉字 ∪ 内置 3 本示范书全文字符`，体积约 **2.5–3.2 MB**。极少数生僻字回退系统字体；CI 必须跑**缺字检查**（扫描全部 UI 文案与 3 本内置示范书正文，发现子集外字符即失败）。
- **编译期禁粗体硬锁**：业务层统一使用 `<SerifText>`。其 props 类型为 `Omit<TextStyle, 'fontWeight'>`，从 TypeScript 类型层面封死 `fontWeight`，任何粗体衬线在编译期即报错。描述性文字统一使用 `<SansText>`。
- **禁止绕过封装**：ESLint 规则禁止业务代码直接书写衬线 `fontFamily`（不得绕过 `<SerifText>` / `<SansText>` 封装），也禁止通过 `style` 断言、模块补丁等方式恢复 `fontWeight`。
- **系统无衬线**：阅读器长正文与 UI 无衬线描述统一使用 **Android 系统默认无衬线字体**（不写死 `sans-serif-medium`、`Noto Sans CJK` 等具体字体名），保证 100% 零缺字并跟随系统字体设置。
- 原规范中「Medium 500 only below 15pt」等 iOS 字重细则在 Android 侧由 `<SerifText>` 的单一 Regular 字重取代；层级只靠字号与颜色表达。

### PO-2 · 轻阅读器独立护眼三色模式

- **仅轻阅读器正文页**支持切换三档护眼纸色：
  - 纯白 `#FFFFFF`（默认，与 `sheet` 一致）
  - 暖米 `#F5F0E4`
  - 夜读墨绿 `#10201A`，配浅米正文 `#EAE4D7`
- 该模式是阅读器**局部**状态，不进全局主题；离开阅读器立即回归 `Baize Folio`（台呢 `#0E3B2C` + 白纸），其他页面不得出现护眼纸色。
- 夜读模式下正文、标题、辅助信息对比度均须 `≥ 4.5:1`；链接仍用 indigo `#3B36D9` 的可读替代（`#A9C4B7`）而非新增颜色。
- 海报色、书封、圆角与排印规则在阅读器内继续有效，只替换「纸底色」这一项。

### PO-3 · 刷题正误语义反馈

- **选对**：`#0E3B2C` 实心勾环（白色勾，勾环直径 24dp、描边 2dp）+ 极淡 `#EAF3EE` 选项高亮；禁止亮绿大面积填色。
- **选错**：规范既有锈橙 `#C9500F` 描边（1.5dp）+ 该色文字提示（Sans 13.5dp Medium）；禁止亮红大面积填色、禁止整块红底横幅。
- 正误反馈只出现在答题选项与结果行；不改变「一屏一个实心键」的规则，选项高亮不算实心键。

### PO-4 · 单书页双操作胶囊

- 单书详情页固定双操作：
  - 主操作：实心近黑胶囊 `#1B1B1F`，白字 `继续阅读`（Key Capsule，54dp 高，全内容宽）。
  - 次操作：暖米 Quiet Capsule `#F4F2EC`，Ink 字 `直接刷题`（与主操作同形，紧邻其下，间距 10dp）。
- 两枚胶囊都是 capsule，不得使用 14–16dp 圆角矩形；一屏仍只有一个实心键（即主操作）。

### 品牌图标与启动页锚点（Glint Variant C）

- **终选图标**：Variant C（folded corner）——浅宣纸底 `#F7F4EC` + 深森绿 `#0E3B2C` 圆润书页 + 书内负空间浅宣纸色蜷猫 + 右上角暖黄 `#F6C32C` 折角。
- **Android Adaptive Icon**：透明前景 `apps/mobile/assets/adaptive-icon-foreground.png`（1024×1024 RGBA，主体严格落在 66% 安全圆内，即所有非透明像素距画布中心 `< 341.33px`；本仓库锁定实际最大半径 `315–332px`）+ 实色背景 `#F7F4EC`。同一前景必须能在圆形、圆角矩形、方圆形、水滴形遮罩下零裁切。
- **完整图标**：`apps/mobile/assets/icon.png`（1024×1024，不透明 `#F7F4EC` 实底，主体宽约占画布 `72%–76%`）。
- **启动页**：`apps/mobile/assets/splash-icon.png`（1024×1024 RGBA 透明外底）+ Expo SplashScreen 背景色 `#F7F4EC`；图形居中于 `(512, 512)`，非透明像素最大半径同为 `315–332px`，兼容 Android 12+ 圆形 Splash 图标安全区。
- **切图工艺红线**：严禁全局阈值去背（会把书页内部的浅宣纸蜷猫一起抠掉）。必须从四角做外围连通 Flood-Fill 去底，再对外轮廓 1–3px 过渡带做软 alpha 与去底色混合（Soft Alpha Matting / Color Decontamination），保证在深色与浅色背景上均无白边、无锯齿；书页内部（深绿页身、暖黄折角、浅宣纸蜷猫）保持 `alpha = 255` 全不透明。锁定安全区数值：所有非透明像素距中心最大半径 `315–332px`（66% 安全圆半径 341.33px）。

### Android 工艺与依赖红线

| 项目 | 锁定值 |
|------|--------|
| Expo | SDK 57（React Native 0.86） |
| minSdk | 26 |
| targetSdk | 36 |
| 系统栏 | edge-to-edge 全面屏，所有页面读取安全区 insets（状态栏、导航栏、手势条、刘海/挖孔） |
| 触控热区 | 所有可点元素 `≥ 48×48dp` |
| 图标 | 统一 `lucide-react-native` 矢量图标；**严禁 emoji 当 UI 图标** |
| 对比度 | 正文文字 `≥ 4.5:1` |
| 动效 | 全部 11 个动效统一接入 `useReducedMotion()`，减少动态时直接落到终态 |

- **禁止依赖**：明确禁止引入 `expo-blur` 与 `expo-linear-gradient`。对应规范第 6 节「no blur materials, no glass, no gradients」——不使用毛玻璃、渐变、内阴影；分隔靠 hairline，层级靠纸与台呢的对比。
- 依赖引入需经评审：任何新增原生模块都必须说明 Android 权限、包体增量与 minSdk 影响；不得为视觉效果引入上述两类库。

---

All dimensions are iOS points (the front matter writes them as `px`; 1px = 1pt), measured on a 440pt-wide reference phone. This file describes a *style*. The example screens it mentions (a welcome screen, a feed, a statistics screen, a detail page) are only examples: carry the treatment to whatever the product is.

## 1. Visual Theme & Atmosphere

Baize Folio is a card table. The screen is a deep, slightly blue green (`#0E3B2C`) — the felt — and the content arrives as crisp white paper laid on it: a tall sheet with 28pt top corners that runs off the bottom of the screen, or a free 18pt-radius card with felt showing on all sides. The green is the *ground*, not a header bar: every screen lets some of it show, even if only the band behind the status bar.

The voice is a high-contrast display serif at **Regular weight**. It names things: the screen ("Your season", 42pt), a group or item (31–35pt), a section (23pt), a person or a row (19.5pt), a figure (50pt on the felt, 22pt on paper). Everything that *describes* those things — bylines, counts, dates, button labels, captions — is a neutral system grotesk at 13–15pt in grey. Serif names, sans describes.

Colour discipline is the other signature. The interface itself owns **two inks only**: indigo (`#3B36D9`) for links and the unread dot, and near-black (`#1B1B1F`) for the one filled key on a screen. All the brightness — orange, cobalt, yellow, pink, mint, plum — is locked inside *content*: portrait cover tiles, flat illustrated pictures, round portraits, all in flat poster hues. They keep the dark-green-and-white scheme from feeling austere. A finished screen should look like a green table, white paper, black type, and a scatter of small bright posters.

Depth is almost absent: paper lies flat on the felt with no shadow and no border, hairlines (`#E9E7E1`) divide it, and the only cast shadow belongs to a small white-rimmed cover placed *on top of* something. The mood is a club noticeboard set by a good typographer: warm, literate, a little festive.

**Key Characteristics:**
- Deep green baize ground (`#0E3B2C`) with two or three huge tonal discs (`#15493A`, `#0A2E22`); visible on every screen
- Pure white paper (`#FFFFFF`) as full-width sheets (28pt top corners, runs to the bottom) or free cards (18pt radius, 16pt from the edges)
- A display serif at Regular weight for every name, title and figure; never bold, never italic
- Two UI inks: indigo `#3B36D9` (links, unread dots) and near-black `#1B1B1F` (the one filled capsule key; it inverts to white on the felt)
- Poster hues only inside covers, pictures and portraits — never on controls, text or surfaces
- Baize green returns on white only as *data*: chart bars, 3pt progress lines, completed check marks
- Portrait cover tiles (1 : 1.41, 5–8pt radius) as the recurring object: in strips, shelves, thumbnail rows, or one inset tile straddling a picture's lower edge
- White tab bar under one hairline, outline glyphs, a ringed plus in the middle

## 2. Color Palette & Roles

### The Baize (ground)
- **Baize** (`#0E3B2C`): the screen background, always. Runs behind the status bar and the home indicator.
- **Baize Lift** (`#15493A`) / **Baize Deep** (`#0A2E22`): two or three discs 560–680pt across, mostly off-screen (one top-right at 75% opacity, one mid-left at 70%, optionally one bottom-right at 45%), so the felt has broad soft curves. Baize Deep is also the fill of a tab bar that sits on the felt.
- **On Baize** (`#FFFFFF` / `#A9C4B7` / `#6E9483`): primary, secondary and tertiary text on the felt.
- **Baize Hairline** (white 13%): dividers on the felt. **Baize Chip** (white 9%): fill of chips and round keys on the felt; chip text `#D3E2DA`.

### Paper
- **Sheet** (`#FFFFFF`): sheets and cards. Pure white, never cream or grey.
- **Wash** (`#F4F2EC`): small wells *inside* paper — a date tile, an input, a quiet button, a glyph tile. Never a page or a whole card.
- **Hairline** (`#E9E7E1`): 1pt dividers on paper; ring of the tab bar's plus.
- **Ink** (`#17171A`): serif titles, names, figures, glyphs. **Ink 2** (`#5E6064`): bylines, body, captions. **Ink 3** (`#9A9CA1`): timestamps, counts, eyebrows, inactive tabs, overflow dots.

### Interface inks (the only colour the UI owns)
- **Indigo** (`#3B36D9`): text links ("All sowings", "Add to calendar", "9 people you follow") and the 8pt unread dot. Text and dots only — never a fill for buttons, chips, bars or icons. Not used on the felt (it disappears); links there are `#A9C4B7`.
- **Key** (`#1B1B1F`): fill of the one filled capsule key per screen, with white label. On the felt the key inverts: white fill, Ink label. Also the single emphasised bar in a chart.

### Poster hues (content only)
Orange `#F2681C` · Rust `#C9500F` · Yellow `#F6C32C` · Cobalt `#2457E6` · Cream `#F4EEDD` · Pink `#F2A7B8` · Rose `#E8527A` · Plum `#4B2A63` · Leaf `#1F7A4D` · Mint `#BFE3D0` · Night `#12231C`.

They are the fields and shapes of covers, pictures and portraits: one flat field colour plus two or three contrasting shapes. Pair strongly (orange on cobalt, leaf on yellow, rose on mint, orange on night). They never colour a button, a tag, a chart, a text line or a card background.

### Semantic
- **Done / progress**: Baize `#0E3B2C` as a fill (check mark, progress line, bar). No bright green.
- **Warning / overdue / error**: Rust `#C9500F` as 13.5pt Medium *text* only — a plain phrase that replaces the time fragment of a meta line; no red fills, no tinted banners.

## 3. Typography Rules

### Font Family
- **Display serif**: `New York` (the iOS system serif, `Font.system(design: .serif)`). Regular 400 everywhere; Medium 500 only below 15pt (a chart annotation, a cover's printed name). React Native / web stack: `ui-serif, "New York", "Times New Roman", Georgia, "Songti SC", "Noto Serif CJK SC", serif`.
- **Sans**: `SF Pro` (the system font). Regular 400, Medium 500, Semibold 600. Stack: `system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif`.
- **Chinese**: New York and SF Pro have no Chinese glyphs. Every sans role is `PingFang SC`. The serif roles use `Songti SC` Regular so names and titles keep the serif voice (if no Song face is available: `PingFang SC` Regular, never Semibold, same sizes). Digits stay in New York. A Chinese eyebrow is 11.5pt Semibold with +1.1pt tracking; a Chinese date tile writes the weekday as "周五".

### Hierarchy

| Role | Font | Size | Weight | Colour | Line Height | Notes |
|------|------|------|--------|--------|-------------|-------|
| Welcome line | Serif | 52pt | 400 | On Baize | 1.06 | Full-baize screens only; 2–3 short lines, left-aligned |
| Screen title | Serif | 42pt | 400 | On Baize | 1.1 | On the felt above a sheet; one line |
| Figure (felt) | Serif | 50pt | 400 | On Baize | 1.0 | Unit beside it: Serif 24pt in `#A9C4B7` |
| Card title | Serif | 35pt | 400 | Ink | 1.1 | The subject of a detail card; 1–2 lines |
| Headline | Serif | 31pt | 400 | Ink | 1.14 | A post or article title inside a sheet |
| Section head | Serif | 23pt | 400 | Ink | 1.2 | Opens each section of a sheet |
| Fact figure | Serif | 22–23pt | 400 | Ink | 1.2 | Small numbers on paper; the day in a date tile |
| Name | Serif | 19.5pt | 400 | Ink | 1.25 | A person, a row title, an event |
| Bar title / key label | Sans | 17pt | 600 | Ink / white | 1.2 | Top-bar menu title, big key |
| Body | Sans | 15pt | 400 | Ink 2 | 1.45 | Descriptions; subtitle on the felt (`#A9C4B7`) |
| Byline | Sans | 15pt | 500 + 400 | Ink + Ink 2 | 1.3 | "Odile and Bram" medium + "host" regular |
| Action line / small key | Sans | 14pt | 400 / 600 | Ink 2 / white | 1.3 | "Made a list: *link*"; 34pt key label |
| Link | Sans | 13.5–14pt | 500 | Indigo | 1.3 | Always Medium, never underlined |
| Meta | Sans | 13–13.5pt | 400 | Ink 2 / Ink 3 | 1.3 | Sub-lines, timestamps, counts, figure labels |
| Eyebrow | Sans | 11.5pt | 600 | Ink 3 | 1.2 | CAPS, +1.1pt tracking; one per sheet |

### Principles
- **Serif names, sans describes.** If a line is the *name* of a screen, section, person, item or amount, it is serif. If it tells you something about that thing, it is sans. A row's title is serif 19.5pt; its "10:00 · 31 going" is sans 13.5pt.
- **Regular weight carries the serif.** Hierarchy comes from size (52 → 42 → 35 → 31 → 23 → 19.5), never from bold. A bold serif or a sans headline breaks the style immediately.
- **Left-aligned, sentence case.** Centred text only inside buttons and date tiles. Capitals only in the eyebrow and the 10pt weekday of a date tile.
- **Tight display leading.** Set explicit line heights for the serif (52/55, 42/46, 35/38, 31/35) — default leading is too loose.

## 4. Component Stylings

Each component says what it is for. The examples are from the reference screens; replace the content freely.

### Surfaces

**Sheet** — the main paper
- White, full screen width, top corners 28pt (continuous), bottom square; it runs to the bottom edge of the screen (under the tab bar). No shadow, no border.
- Inner margins 24pt (20pt when it holds a feed). Top padding 22–26pt before the first section head.
- Sections inside are separated by a 1pt Hairline with 20pt of paper above and below.
- Use for: the scrolling body of almost any screen — a feed, a list, charts, settings.

**Free Card** — one subject, shown whole
- White, 18pt radius, 16pt from the screen edges, felt visible all round. No shadow, no border.
- A picture may sit flush at the top (≈200pt tall, clipped by the card's corners); content padding 20pt sides, 18pt bottom.
- Use for: the subject of a detail page, a featured item, a carousel of items on the felt. One or two per screen; do not tile the felt with many small cards.

**Wash Well** — a small tinted block inside paper
- `#F4F2EC`, 10pt radius. The date tile is 50×54pt: 10pt Semibold caps weekday (Ink 2, +0.8 tracking) over a serif 23pt day. A glyph tile is 44×44pt with a 20pt outline Ink glyph.
- Use for: a date, a category glyph at the head of a row, an input field. Not for: section backgrounds or whole cards.

### Buttons

**Key Capsule** — the one filled action
- Big: full content width, 54pt tall (56pt on the felt), capsule, fill `#1B1B1F`, label Sans 17pt 600 white. On the felt: fill white, label Ink.
- Small: 34pt tall, 17pt horizontal padding, label Sans 14pt 600 ("Follow").
- One filled key per screen is the rule that keeps the page calm: the big one pinned at the bottom of a sheet, or a small one in a row. Pressed: opacity 0.85.

**Quiet Capsule** — any second action
- Same shapes; fill Wash `#F4F2EC`, label Ink 600. On the felt: fill white 9%, label `#D3E2DA` Sans 14pt 500. No outline, no colour.

**Text Link** — Indigo, Sans 13.5–14pt 500, no underline; on the felt, `#A9C4B7` 15pt 500, centred under a key ("I have an account"). Use for "see all", inline actions inside a meta line, the secondary action under a big key.

**Round Key** — 40pt circle, fill white 9%, 16pt Semibold white glyph. Back and share on the felt. On paper the same key is Wash-filled with an Ink glyph.

**Bare Glyph** — 20–21pt regular-weight outline glyph in Ink, 30pt slot, no shape behind it. Top-bar actions inside a sheet, heart / comment / share under a post. An unread state is an 8pt Indigo dot with a 1.5pt white ring at the glyph's top-right.

**Chip** — 34pt capsule, 15pt horizontal padding, Sans 14pt 500, optional 7pt filled triangle after the label. On the felt: fill white 9%, text `#D3E2DA`; selected: fill white, text Ink. On paper: fill Wash, text Ink 2; selected: white fill with a 1.2pt Ink ring, text Ink. Use for a period picker, a filter row. Not for status tags — status is a plain meta line.

### Navigation

**Sheet Bar** — 60pt row at the top of a sheet, 20pt side padding, Hairline under it: a small mark, then a title in Sans 17pt 600 with an 11pt bold chevron-down; trailing, up to three bare glyphs 16pt apart. Use on feed-like home screens where the sheet starts just under the status bar.

**Felt Bar** — on the felt, 16pt side padding: a Round Key at each end and a centred Sans 15pt 500 label in `#A9C4B7` naming the *kind* of thing ("Circle"). Use on pushed / detail screens.

**Felt Title Block** — 24pt side margins, 10pt under the status bar: serif 42pt title, 4pt below a Sans 15pt `#A9C4B7` subtitle; an optional Chip top-right. Use on dashboards, statistics, profile, any tab root that opens with numbers.

**Tab Bar** — the reference tab bar; use it whenever the product has tabs
- 58pt tall plus the bottom safe area; white, one 1pt Hairline on top, no shadow, no blur.
- 3–5 equal slots: a 20pt outline glyph in a 24pt-tall box, 4pt gap, label Sans 10.5pt. Active: filled glyph variant (or the same glyph with a heavier stroke), Ink, label 600. Inactive: Ink 3, label 500. No pill, no indicator bar, no colour.
- Create action: the middle slot is a **ringed plus** — a 42pt circle with a 1.2pt Hairline ring and an 18pt Medium Ink plus, no label. Without a create action, just 3–5 ordinary slots.
- On a full-baize screen with no sheet reaching the bottom, use the dark variant: fill `#0A2E22`, top hairline white 13%, active white, inactive `#6E9483`, plus ring white 28%.

**Floating Button** — the reference screens put "create" in the tab bar; prefer that. If the product needs a floating button (no tab bar, or the centre slot is taken): a 56pt circle filled `#1B1B1F` with a 22pt white plus, 20pt from the trailing edge and 16pt above the tab bar, shadow `rgba(0,0,0,0.22) 0 5 10`. It then *is* the screen's filled key.

### Lists & Rows

**Person Row (post head)** — 44pt round portrait, 12pt gap; serif 19.5pt name with a 13pt Ink 3 age on the same baseline (7pt gap); 2pt below, a Sans 14pt Ink 2 action line that may end in an Indigo Medium link. Trailing: an optional small Key Capsule, then a 17pt Semibold ellipsis in Ink 3. Use for: who did what — a feed item's head, a member, an assignee, a comment.

**Item Row** — the general list row
- 64–70pt tall. Leading (pick one): a 50×54pt date tile, a 44pt glyph tile, a 44pt portrait, a 30pt-wide mini cover, or a 24pt check ring. 14pt gap.
- Title: serif 19.5pt Ink, one line. 3pt below: Sans 13.5pt Ink 2 meta with " · " separators; one fragment may be an Indigo link.
- Trailing (optional): Sans 13pt Ink 3 time; a serif 19.5pt value; a 26pt portrait or stack (the person's name then goes in the meta line); an Ink 3 ellipsis. No disclosure chevrons.
- Rows are separated by a 1pt Hairline across the full content column (it runs under the leading element too). The 64–70pt height includes the row's own padding.
- Use for: events, tasks, transactions, messages, settings — anything dated or named. Not for: long prose (use Body under a Headline).

**Check Ring** — when the product has done / not done
- 24pt circle. Open: 1.5pt Ink 3 ring, empty. Done: filled Baize `#0E3B2C` with a white 13pt check (2pt stroke).
- A done row's title drops to Ink 3; no strike-through, no bright green.
- **Step Row** (sub-steps, checklists, settings inside a panel): 46pt tall, check ring, 12pt gap, serif 17.5pt title, optional trailing Sans 13pt Ink 3 meta; full-width hairlines between rows.

**Section Head** — serif 23pt Ink on the left; on the same baseline at the trailing edge either an Indigo link (Sans 14pt 500, "All sowings") or a count (Sans 13.5pt Ink 3, "4 trays"). Optional sub-line 4pt below: Sans 13.5pt Ink 2. 14–16pt before the section's content.

**Eyebrow** — Sans 11.5pt 600 caps, +1.1 tracking, Ink 3 ("NEXT SWAP"). Use once, to label a compact bottom panel that has no serif section head. Not a substitute for section heads.

**Counts Row** — under a post: heart 20pt + count, 20pt gap, comment 19pt + count (Sans 15pt 500, 7pt after the glyph), share glyph at the trailing edge; all Ink.

### Covers, Pictures, Portraits (where the colour lives)

**Cover Tile** — a portrait poster, 1 : 1.41, radius ≈ 5.5% of width (5–8pt), 0.5pt black 10% edge
- A flat poster field; a slightly darker band across the top 8.5% (a folded flap); from 60pt wide, a thin keyline frame in the lettering colour at 32% opacity; one bold geometric motif filling about 60% of the width — a different construction on each cover (overlapping discs, a fan of leaf shapes, a star, stacked bars, a single large glyph), never the same badge recoloured; from 76pt wide, the item's name centred low in serif Medium at 11% of the width — omit it whenever it would fall under 10pt (always the case for Chinese below 100pt) and let the motif fill the tile. Lettering is white on dark fields, Ink on pale ones.
- Sizes: 120pt in a strip (10pt gaps, bleeding off the right edge), 88pt four-across as a shelf, 30pt as thumbnails (3pt radius, 8pt gaps, directly after their label, a "+57" count in Sans 13.5pt 500 Ink 2 at the row's trailing edge). From 100pt a small bookmark glyph may sit top-right.
- Use for: any item with a "face" — a book, record, recipe, plant, list, project, room, category, plan. If the product's items have no artwork, *draw* covers this way; that is the style's own answer to "no images". Not for: people (use portraits) or wide pictures.

**Shelf Item** — an 88pt cover (78pt on a 390–402pt phone), 10pt below a serif 14.5pt name, 7pt below a 3pt progress line, 6pt below a Sans 11.5pt Ink 2 caption ("9 of 12 up"). Four across with equal gaps. Use for collections with per-item progress.

**Inset Cover** — the signature emphasis: a 92pt cover with a 2.5pt white rim and the one shadow (`rgba(0,0,0,0.22) 0 5 10`), straddling the lower edge of a card's picture — about two-thirds on the picture, one-third on the white — 20pt from the left. To its right on the white, in a 30pt-tall line: the people attached to the subject (a portrait stack) and one Indigo link — or nothing. On a card whose picture is under 180pt the cover shrinks to 76pt. Use once per screen, on the card that is the screen's subject. The same rimmed tile may lie loose on the felt, tilted 4–10°, in a spread that bleeds off both edges (welcome and empty screens).

**Picture** — a flat vector scene in poster hues: one field colour, two huge discs of the same hue a step lighter and darker (overlay white 10% / black 12% circles), and three or four simple objects built from circles, rounded bars and leaf shapes in contrasting poster hues — objects stand on the picture's bottom edge or on one pale ledge bar; no dark floor band. 12pt radius when inset in a sheet (≈300pt tall); flush and square when it tops a card (≈200pt; never under 150pt — let the page scroll rather than crush the picture). No photographs, gradients, overlaid text or scrims. If you cannot draw a scene, use a strip of Cover Tiles instead of a grey placeholder.

**Portrait** — a circle with a poster-hue field and a flat vector bust (hair, face, shoulders in three flat tones); 44pt in rows, 26pt in stacks. Fallback: a poster-hue disc with a serif initial in white or Ink. **Portrait Stack**: 26pt portraits overlapping by 30%, each with a 2pt ring in the surface colour.

### Data

**Figure Trio (on the felt)** — three equal columns, 24pt side margins, 24pt under the title block: a serif 50pt white figure (unit in serif 24pt `#A9C4B7`), 3pt below a Sans 13pt `#A9C4B7` label; columns left-aligned and divided by 1×70pt white-13% rules with 20pt after each rule. Use for the 2–3 numbers that summarise the screen. Not for more than three.

**Fact Trio (on paper)** — after a Hairline, 14pt down: three equal columns of serif 22pt Ink over Sans 12.5pt Ink 2 ("214 / growers"). No dividers, no tiles. Use under a card's description for the subject's three key facts.

**Bar Chart** — ≈178pt tall inside a sheet
- Bars 15pt wide, 4pt radius, Baize `#0E3B2C`. The one bar being talked about is Key `#1B1B1F` with a serif 14pt Medium annotation centred above it ("6 packets"). The current, unfinished slot is an *outlined* bar (1.5pt Baize, no fill).
- Dashed Hairline gridlines (2 on, 4 off) at 2–3 values with Sans 11pt Ink 3 labels at the left; a solid 1pt Ink baseline; Sans 11.5pt Ink 3 labels under every fourth slot, the current one 600 Ink ("Now").
- Use for any quantity over time. No poster colours, no gradients, no legends.
- **7-slot version** (a week): 110–120pt tall including labels; bars 20pt wide; a label under every slot; slots that have not happened yet show a 3pt Hairline stub on the baseline; the emphasised black bar and the outlined current bar may both appear.

**Progress Line** — 3pt capsule, Hairline track, Baize fill; a Sans 11.5pt Ink 2 caption under it. Use for any ratio. No rings, gauges or percentage badges.

### Composite: Bottom Action Panel
A Sheet pinned to the bottom of a detail screen (≈260pt): Eyebrow → 12pt → an Item Row with a date tile → Hairline → a thumbnail row (Sans 13.5pt 500 label, 30pt covers, trailing "+57") → 16pt → the big Key Capsule. Use whenever a detail screen ends in one decisive action.

### Input Fields
- 50pt tall, Wash fill, 12pt radius, no border; text Sans 15pt Ink, placeholder Ink 3; focus is a 1.2pt Ink ring. Search is the same field as a capsule with a 17pt Ink 3 magnifier.

## 5. Layout Principles

### Spacing System
- Base unit 2pt; common steps 4, 6, 10, 12, 14, 16, 18, 20, 24, 26.
- Margins: 24pt for text on the felt and inside sheets; 20pt inside feed sheets and cards; 16pt between a free card or felt bar and the screen edge.
- Vertical: 18pt above a row group, 14–16pt between a head and its content, 20pt each side of a section hairline, 26pt from the last line on the felt to the top of the sheet.

### Four Screen Postures
Every screen is one of these. Pick by how much the felt should show.
1. **Full baize** (welcome, onboarding, empty, success): wordmark row, a 52pt serif line, tilted Inset Covers spread across the middle, a white Key Capsule and a text link at the bottom.
2. **Sheet-led** (feeds, inboxes, long lists): the sheet starts 6pt under the status bar, so the felt is only a band at the top; Sheet Bar, then content divided by full-width hairlines; white Tab Bar.
3. **Split** (home dashboards, statistics, profile): Felt Title Block and a Figure Trio on the felt (roughly the top 30%), then a Sheet with two or three sections; white Tab Bar.
4. **Table** (detail): Felt Bar, a Free Card holding the subject, 14pt of felt, then a Bottom Action Panel.

### Assembling a Typical Home Screen
For a home screen with summary numbers, a small chart, quick actions, a recent list and tabs, use the **Split** posture, top to bottom:
1. **Felt Title Block**: serif 42pt greeting or screen name, a 15pt subtitle with the date or scope, a Chip top-right for the period or group.
2. **Figure Trio** on the felt for the 2–3 summary numbers.
3. **Sheet**, 26pt below, holding the sections below in the order the product needs. Whatever the order, **a colour-carrying section (the Shelf, or the member row) must be visible on the first screen**: in a list-first product, show only the first 3 Item Rows under their Section Head (the rest stay behind the head's Indigo "All 5" link — no second list section) and put the Shelf or member row directly after; never let a long list and a chart push all the covers below the fold.
4. **Members or quick actions**: a Section Head, then one row of 3–5 round items in equal columns across the content width, each centred in its column: for people, 44pt Portraits with a serif 14.5pt name and an optional Sans 11.5pt Ink 2 line; for actions, 48pt Wash circles with a 20pt outline Ink glyph and a Sans 12pt Ink 2 label 6pt below.
5. **Shelf**: when the product has collections (lists, rooms, categories, projects), a Section Head with a count, then four Cover Tiles with names and progress lines. It is the most characteristic section of the style and brings the colour; a product may have both this and the member row.
6. **Item Rows** under a Section Head with a count or link — tasks, entries, messages.
7. **Chart**: a Section Head with an Indigo "see all" link, then a 7-slot Bar Chart (or a Progress Line when there is only one ratio).
8. **Tab Bar**, white, with the ringed plus as the create action. Sections are separated by Hairlines; the last visible one is simply cut off by the tab bar.

A sheet should be full: two or three sections visible at once (more below the fold is fine), each with a serif head. Do not leave a tall empty sheet with one widget in it, and do not shrink the type to fit more.

### Where the Colour Goes
Every screen needs poster colour *somewhere in the content*: portraits in rows, a strip or shelf of covers, mini-cover thumbnails, a picture. A screen of only green, white and grey text is under-dressed for this style.

### Border Radius Scale
- 4pt: chart bars · 5–8pt: cover tiles · 10pt: wash wells, date tiles · 12pt: inset pictures, inputs · 18pt: free cards · 28pt: sheet top corners · capsule / circle: every button, chip, key, portrait
- There are no 14–16pt "rounded rectangle" buttons and no square-cornered cards.

## 6. Depth & Elevation

| Level | Treatment | Use |
|-------|-----------|-----|
| Felt | `#0E3B2C` with tonal discs | The ground of every screen |
| Paper | `#FFFFFF`, no shadow, no border | Sheets, free cards, tab bar |
| Well | `#F4F2EC`, 10–12pt radius | Date tiles, glyph tiles, inputs, quiet buttons |
| Laid on top | 2.5pt white rim + `rgba(0,0,0,0.22) 0 5 10` | Inset Cover; the optional Floating Button (shadow only) |

Paper separates from felt by contrast alone. Shadows are reserved for the few small objects that physically lie on top of something else. No blur materials, no glass, no gradients, no inner shadows.

## 7. Do's and Don'ts

### Do
- Lay white paper on Baize `#0E3B2C` on every screen; serif Regular for names and figures, small grey sans for the rest; two UI inks only (indigo links, one black capsule key)
- Use Baize green on paper only for data: bars, progress lines, done marks

### Don't
- Don't set a serif in bold or italic, and don't use a sans headline
- Don't colour a button, chip, tab, icon or tag with green, indigo or any poster hue
- Don't put shadows or borders on sheets and cards; don't use gradients, glass or blur
- Don't use photographs, grey image placeholders or emoji as artwork
- Don't tint paper (no cream cards, no coloured stat tiles) and don't put white cards on a grey or white page — the page is the felt
- Don't make covers square or rounded-square; they are portrait, 1 : 1.41
- Don't use rings, gauges, donuts or multi-colour charts
- Don't add disclosure chevrons to rows or strike through done items

### Reference habits, not laws
These are what the reference screens happen to do. Follow them by default; when the product needs otherwise, use the stated alternative rather than dropping the element.
- *One filled key per screen.* If a screen truly has two equal actions, make the second a Quiet Capsule.
- *Tabs are white with a ringed plus.* Three or four tabs without a plus, or a Floating Button, are drawn as in Navigation.
- *Covers everywhere.* A product with no cover-like items still works: use Portraits and glyph tiles in rows, and one Picture or cover strip where a screen needs warmth.
- *Detail pages end in a Bottom Action Panel.* When the subject has more to show (steps, notes, history), the Free Card simply grows and the whole page scrolls under the Felt Bar while the panel stays pinned; the card's first screen is still picture, title, description and Fact Trio.
- *The reference has no checkboxes, inputs, or status text.* Use the Check Ring, Input Fields and Rust status line defined above.

## 8. Responsive Behavior

- Reference sizes are for a 430–440pt-wide phone. At 390–402pt: welcome 46pt, screen title 38pt, figures 44pt (unit 21pt, rules 60pt), card title 32pt, headline 28pt; margins unchanged. At 375pt: 44 / 36 / 42 / 30 / 26pt and 72pt shelf covers.
- Outline glyphs are drawn with a ≈1.8pt stroke at 20pt; an active tab uses the filled variant or a 2.4pt stroke.
- Safe areas: felt runs under the status bar (light status-bar content) and the home indicator; the tab bar's white extends to the bottom edge.

## 9. Agent Prompt Guide

### Iteration Guide
Check a finished screen in this order:
1. Is the page green felt with white paper on it? If the page is white or grey, start over from the ground
2. Are all names, titles and figures serif Regular, and everything else small grey sans? Remove any bold serif or sans headline
3. Count the UI inks: indigo only on links and dots, black only on one capsule key; no coloured buttons, tabs, tags or icons
4. Find the poster colour: there should be covers, portraits or a picture on the screen, and none of it on controls
5. Paper has no shadow, no border, no tint; sections are split by hairlines and serif heads
6. Controls are capsules and circles; sheets 28pt, cards 18pt, wells 10pt, covers portrait
7. Data is Baize-green bars and 3pt lines, with serif figures and sans labels
8. The sheet is full and runs under a white tab bar; nothing is stretched or shrunk to fit
