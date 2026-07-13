# Claude / Codex Usage Dashboard — Cyberpunk Fork

> 你的 AI 訂閱額度，一眼看穿 — 而且**不說謊**。

一個零依賴的本地儀表板：即時顯示 Claude Code（MAX 訂閱）與 Codex 的用量視窗、
自訂 AI provider 的餘額卡片。Cyberpunk 風格、手機平板可看。

本專案 fork 自 [frankchiu-dev/claude-codex-usage-dashboard](https://github.com/frankchiu-dev/claude-codex-usage-dashboard)
（MIT）— 感謝原作者打下的底子。這個 fork 改動幅度很大，見下方
[這個 fork 改了什麼](#這個-fork-改了什麼)。

**English TL;DR:** A zero-dependency, self-hosted dashboard for Claude Code
(MAX) and Codex subscription usage windows, plus user-definable provider
balance cards (BYOK). Fetches Claude usage LIVE from the OAuth usage API with
automatic token refresh (atomically persisted back, so the dashboard and
Claude Code share one token chain), and shows honest STALE badges instead of
presenting cached data as current. Forked from
[frankchiu-dev/claude-codex-usage-dashboard](https://github.com/frankchiu-dev/claude-codex-usage-dashboard) (MIT).

> 🤖 **AI-generated 聲明**：本專案絕大部分程式碼由 AI agents 撰寫
> （OpenAI Codex CLI 實作、Claude 驗收與修復、多模型交叉安檢），人類負責
> 需求、裁決與最終把關 — 也就是所謂 vibe coding 的產出。程式碼經過
> 23 項自動化測試與三個不同模型的發布前審查，但**使用前請自行閱讀原始碼**，
> 尤其它會讀取你的 credentials 檔。信任應該建立在你自己的審閱上。

![Dashboard](docs/screenshot-main.png)

## 為什麼你的額度數字在騙你

Claude Code 的 statusline 快取**只在互動 session 時更新** — 你用得越自動化
（headless、agent、SDK），它凍得越久，而且舊數據看起來跟新的一模一樣。

這個 fork 直接打 Anthropic 的 OAuth usage API 拿即時數據；token 過期就自動續期、
**原子性寫回 credentials 檔**（跟 Claude Code 共用同一條 token 鏈，誰先續期都不會
把對方登出）。拿不到新資料時，畫面明確掛 **STALE 徽章 + 資料時間** — 絕不冒充即時。

系統架構一圖看懂：

![Architecture](docs/architecture.png)

## 這個 fork 改了什麼

| | 原版 | 這個 fork |
|---|---|---|
| Claude 額度來源 | statusline 快取（互動 session 才更新） | **OAuth usage API 即時** + 自動續期寫回，快取僅作 fallback |
| Codex 額度 | 14 天日期資料夾窗口 | 掃描**全部** session 檔取最新快照 |
| 資料誠實度 | 舊數據無標示 | 每個來源標示新鮮度，stale 掛徽章 |
| Provider 餘額 | 固定三家 | **BYOK 通用系統**：自訂 URL / 認證 / JSON 取值路徑 |
| 設定 | 改 code / 環境變數 | `/settings` 頁面（存本地 config.json，secrets 遮罩） |
| 外觀 | 基本深色 | Cyberpunk 主題引擎：4 組 preset + 自訂色，localStorage 記憶 |
| 頁面 | 主頁 + KOBO | 主頁 + `/details` + `/settings` + `/kobo` |

## 特色

- **Claude 即時額度** — 5h / 週視窗、重置倒數；OAuth token 過期自動續期並原子寫回
- **Codex 額度** — 週配額 + credits 餘額(2026-07 上游取消 5h 視窗後的新制);窗口按實際時長歸類,舊版 Codex 仍報 5h 視窗時照樣顯示
  - **Credits 是什麼**:OpenAI 的加購額度,[1,000 credits = $40](https://x.com/OpenAIDevs/status/1983956898786267619)(1 credit = $0.04)。週配額用完後 Codex 先吃訂閱內含額度、再按 token 扣 credits 繼續用([費率](https://learn.chatgpt.com/docs/pricing):GPT-5.5 input 125 / cached 12.5 / output 750 credits per M tokens),所以餘額會出現小數
  - **resets ×N**:可用的限額重置券張數(`rateLimitResetCredits`,推薦獎勵等來源),用一張直接重置 rate limit,與 credits 餘額分開計
- **自訂 Provider 餘額卡** — 內建 DeepSeek / OpenRouter / MiniMax 模板；Custom 模式接任何餘額 API（URL + `bearer`/`header:<n>`/`query:<n>` 認證 + `data.balance` 式取值路徑），單卡失敗不連坐
- **Cyberpunk 主題** — preset + 自訂強調色/底色，即選即預覽
- **電子紙模式（實驗性・未測試）** — `/kobo` 高對比純色頁面，為電子書閱讀器設計。**從沒在任何實機上測過，效果未知** — 我們自己的閱讀器還沒拿來試；它可能很好、也可能根本不能看。能動/不能動都歡迎回報
- **零依賴、零外連** — 純 Node.js，無 npm 套件、無 build step、無 CDN；secrets 不離開你的機器

## 快速開始

```bash
git clone https://github.com/dow1226/quota-deck.git
cd quota-deck
node server.js
# → http://localhost:8794
```

需求：Node.js 18+、已登入的 Claude Code（`~/.claude/.credentials.json`）、
（可選）Codex CLI（`~/.codex/sessions`）。

其餘全部在 `http://localhost:8794/settings` 設定：資料來源路徑、provider
API key（每列附 TEST 鈕即時驗證）、主題配色 — 存在本地 `config.json`
（已在 `.gitignore`，永遠不會進版控）。

## 專案結構（前後端分離）

```
server.js          後端：API、OAuth token 生命週期、codex app-server 探測、
                   靜態檔服務、/kobo 頁（見下）
public/            前端：純靜態檔，無 build step，直接改直接生效
  index.html       主頁殼；server 以 <!--BOOT_STATE--> 注入一行首屏資料（SSR 不閃）
  details.html
  settings.html
  assets/          各頁 css / js + 三頁共用的 theme-boot.js
test/              node --test，零依賴
```

唯一例外：`/kobo` 電子紙頁**刻意**留在伺服器端渲染 — 它的目標裝置是不跑
JS 的電子書瀏覽器（`<meta refresh>` 整頁重刷），靜態殼 + client fetch 對它
反而是退化。

## 安全注意

- Server 預設綁 `0.0.0.0` 方便手機/平板觀看。**dashboard 本身沒有登入驗證** —
  不可信網路請改 `HOST=127.0.0.1` 或用防火牆圈住。
- 所有 secrets 只存在本地 `config.json` 與你原本的 credentials 檔；
  頁面一律遮罩顯示（僅末四碼），server 不對外發送任何遙測。

## 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8794` | 綁定位址與埠 |
| `CLAUDE_CREDENTIALS` | `~/.claude/.credentials.json` | Claude OAuth 憑證路徑 |
| `CLAUDE_USAGE_API` | Anthropic OAuth usage 端點 | 一般不用改 |
| `CLAUDE_API_CACHE_MS` | `90000` | usage API 快取毫秒（端點有限流，勿低於 60000） |
| `DISPLAY_MODE` | `remaining` | `remaining` 剩餘 / `used` 已用 |
| `CODEX_BIN` | `codex` | codex 執行檔；systemd/cron 下請填**絕對路徑**（非互動 PATH 通常沒有 `~/.local/bin`） |
| `CODEX_APPSERVER_POLL_MS` | `180000` | app-server 探測間隔（3 分鐘） |
| `CODEX_APPSERVER_TIMEOUT_MS` | `10000` | 單次探測逾時，超時強殺子進程 |
| `CODEX_APPSERVER_DISABLED` | — | 設 `1` 關閉探測，退回純讀 session 檔的舊行為 |
| `CLAUDE_LAST_GOOD_MAX_MS` | `21600000` | 上游故障（如 429 窗口）時，最後一筆好資料可頂用多久（6h，帶年齡標示） |
| `CLAUDE_FALLBACK_MAX_MS` / `CODEX_FALLBACK_MAX_MS` | `21600000` | fallback 資料超齡就**藏數字**只留原因 — 兩天前的「77%」比「沒資料」更會騙人 |

## 開機自動啟動

- **Windows:** `install-autostart.bat`
- **macOS:** `install-autostart-macos.sh`
- **Linux:** systemd user unit（見下節，headless 部署同款）

## 跑在 server / 小機器上（headless 部署）

這個 dashboard 是**自給自足**的追蹤者：兩側資料源都是主動的（Claude 走帳號級
OAuth usage API 並自己續 token；Codex 每隔幾分鐘用 `codex app-server` 問一次
帳號級 rate limit，不跑模型、不耗額度）。部署機器**不需要**有人在上面跑
Claude Code / Codex session——你在任何機器上用掉的額度，這裡都看得到。
樹莓派等常開小機器是理想宿主。

部署步驟：

1. 裝 Node ≥18、Claude Code CLI、Codex CLI。
2. 各登入一次當種子：`claude`（進去再退出即可）與 `codex login`。
   之後 token 續期由 dashboard / codex 自己維持。
3. `node server.js`，或包成 systemd user unit：

```ini
# ~/.config/systemd/user/claude-codex-usage-dashboard.service
[Unit]
Description=Claude/Codex Usage Dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=%h/claude-codex-usage-dashboard
Environment=HOST=0.0.0.0
Environment=PORT=8794
# 非互動環境 PATH 沒有 ~/.local/bin — codex 用絕對路徑
Environment=CODEX_BIN=%h/.local/bin/codex
ExecStart=/usr/bin/node %h/claude-codex-usage-dashboard/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now claude-codex-usage-dashboard
loginctl enable-linger $USER   # 讓 user unit 不用登入也跑
```

**多機注意**：額度是帳號級的，一台部署機就涵蓋全部機器的用量。若要在多台
機器各跑一份 dashboard，**每台自己 login**，不要複製 credentials 檔——refresh
token 是輪替制，兩台共用同一條鏈會互相把對方的 token 作廢（症狀就是
`OAuth refresh failed HTTP 400`）。

## Roadmap

- **v2：實體額度顯示器** — Arduino + 電子紙/LED，額度走下螢幕（純構想 — 套件都還沒拆封）
- AI 換裝：一句話描述 → 本地 LLM 生成整組主題 CSS 變數
- 更多內建 provider 模板（歡迎 PR）

## License

MIT — 見 [LICENSE](LICENSE)（保留原專案版權聲明）。
本專案與 Anthropic、OpenAI 無關，亦不包含其官方標誌。

---

*This fork was built in a homelab by a human + a small fleet of AI agents —
implementation by Codex CLI and Claude, architecture diagrams by a Hermes
agent, dispatched through a self-hosted multi-agent command center.*
