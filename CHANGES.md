# 更新紀錄

## v0.5.4（2026-12-28）

### Docker 多架構建置修正

- GitHub Actions 建置卡滿 6 小時：arm64 在 QEMU 模擬下 `pnpm install` 崩潰（Illegal instruction）後掛住。建置階段改用 `--platform=$BUILDPLATFORM` 原生執行（產物只有 JS 與 WASM，與架構無關），只有執行階段依目標架構產生。
- 工作流程加上 `timeout-minutes: 30`。

### MCP 以 OAuth 登入（#9、#12）
- 只接受 OAuth 的遠端 MCP（例如 Freestyle `mcp.freestyle.sh/mcp`）可以直接登入：新增時伺服器回 401 就自動轉到授權頁，登入後回到 MCP 頁。
- 依 MCP 授權規格：401 的 `WWW-Authenticate` → Protected Resource Metadata（RFC 9728）→ 授權伺服器 metadata（RFC 8414 / OIDC），舊伺服器退回 well-known 與預設端點。
- 動態註冊用戶端（RFC 7591）；不支援時可手動填 client ID / secret。授權碼 + PKCE S256，`resource` 帶 MCP 網址（RFC 8707）。
- Token 加密存進 vault，只綁定該主機；到期前與遇到 401 時自動 refresh，refresh 失效（`invalid_grant`）就登出並提示重新登入。state 只能用一次。
- 換 token 等網路錯誤自動重試兩次；仍失敗時顯示主機、路徑與 socket 錯誤碼（例如 `ENOTFOUND`、`UND_ERR_CONNECT_TIMEOUT`），不再只有 `fetch failed`。OAuth 端點回 3xx 會直接說明轉向哪裡。

### Skills 匯入與強制載入（#10、#13）
- 修正含空白或中文的名稱無法建立 skill。名稱改為 Unicode slug。
- 可貼上整份 `SKILL.md`，或貼 GitHub / raw 網址匯入；會讀 frontmatter 的 `name`、`description`。錯誤會顯示出來，skill 可編輯、刪除。
- 系統提示在 skills 清單上方加上強制規則：動手前先對照清單，可能相關就用 `skill_load` 載入，相符的全部載入，照 skill 的步驟做，任務轉向時再對一次。沒有 skill 或沒有 `skill_load` 時不加。

### 每個模型各自的上下文窗口（#11）
- 設定 → 模型供應商，每個啟用中的模型各有一格上下文窗口（tokens）。順序：模型自己的值 → 供應商預設 → 依模型名稱推測。
- 「取得模型」會帶入供應商回報的上下文（`context_length`、`max_input_tokens`、`inputTokenLimit` 等），例如 OpenRouter 的 Gemini 1,048,576、GPT-5 400,000。
- 推測表更新：GPT-5 400K、Grok-4 256K、GLM-4.5 以後 200K、Qwen3-Max / Coder 262,144、MiniMax-M2 204,800 等，其餘 128K。
- `Context budget (characters)` 改名為 `History trim (characters)`：它只修剪歷史字數，不影響窗口。

### 專案可選用哪些 MCP（#15）
- 專案編輯視窗列出所有 MCP，預設全勾；取消勾選並儲存後，該專案的對話下一輪起就不帶那些工具。之後新增的 MCP 在每個專案預設是勾選的。
- Migration 0020 新增 `projects.mcp_disabled`。

### 專案檔案 zip 以專案名稱命名（#14）
- 在專案裡打包下載，檔名為「專案名稱.zip」，中文名稱也能正確下載（RFC 6266 `filename*`）。專案外仍是 `orbitmind-files-<日期>.zip`。

### 檔案改存物件儲存、垃圾桶

#### 設好 S3 就用物件儲存，否則用 /workspace
- 之前就算設了 `S3_*`，也只有檔案頁上傳的檔案和備份會進物件儲存。Agent 寫的檔案、舊版本備份、產生的圖片都只寫在本機磁碟，而且 Agent 讀不到上傳到 S3 的檔案。
- 現在啟動時會實際對 bucket 寫入、讀回、刪除一個測試物件：
  - 通過：工作區全部放在物件儲存（`workspace/<路徑>`），包括 Agent 寫的檔案、`.versions/` 舊版本、上傳、圖片、備份。本機磁碟只當快取，第一次讀取時才從 bucket 抓。換新的機器或實例也看得到同一批檔案。
  - 沒設或測試失敗：檔案放在 `WORKSPACE_ROOT`（`/workspace`）。失敗原因會寫進 log，也會顯示在檔案頁。
- 瀏覽器上傳直接 PUT 到專案資料夾的 `uploads/<檔名>`，登記成工作區檔案，Agent 可以直接讀。同名檔案會先存成舊版本。
- 開啟物件儲存後的第一次啟動，會把之前只在磁碟上的檔案和版本補傳到 bucket。

#### 刪除會真的刪掉
- 刪除先進垃圾桶，預設保留 7 天（設定 → Files，0 表示立即刪除）。垃圾桶可以還原，也可以單筆永久刪除或清空。
- 保留期過後，排程每小時清一次：刪掉資料庫紀錄、所有版本，以及 bucket 和磁碟上的檔案。原本只是標成 deleted，什麼都不會清。
- 列出專案檔案時會和資料夾對帳：
  - 磁碟上有、紀錄沒有的檔案：補上紀錄。
  - 沒有物件儲存時，紀錄還在但磁碟上已經不見的檔案：移到垃圾桶。
- 刪除專案時，一併刪掉它的資料夾和所有檔案（bucket 裡的也是）。
- Migration 0017 新增 `deleted_at` 和索引。之前刪除的檔案從現在起算 7 天後清除。
- 修正：不同專案裡同名的檔案，第二個專案的紀錄會被悄悄丟掉，沒有版本，也不會出現在檔案頁。原因是唯一索引只建在 `name` 上，改成「專案＋路徑」（migration 0018）。
- 專案外的對話不能再讀寫 `projects/*` 底下其他專案的檔案，`file_list` 也不會列出它們。

#### 測試
- 新增 `test/files-storage.integration.test.ts`，用模擬的 S3 測：
  - 刪除、還原、過期清除後紀錄、版本、快照都不見。
  - 磁碟對帳。
  - 清空本機後從 bucket 讀回，包括 `file_list`、`file_read`、`file_search`。
  - 上傳直接進專案資料夾，Agent 讀得到。
  - 永久刪除和刪除專案會刪掉物件。
  - 開啟物件儲存前寫的檔案會補傳。
  - S3 設錯時退回磁碟並回報原因。
- 伺服器 134 項通過。

---

### 對話效能

#### 第一個字更快出來
- 記憶和知識庫檢索在收到訊息時就開始做，和工具清單、歷史載入、滾動摘要同時進行。原本是在呼叫模型前一個接一個做。
- 記憶和知識庫共用同一次 query embedding（5 分鐘快取，同時發出的相同請求只呼叫一次）。
- 範圍內沒有記憶或知識庫文件時，直接跳過 embedding 和 rerank。原本知識庫是空的也照樣呼叫。
- 實測（embedding API 每次 300ms，連續 5 回合）：記憶與知識庫都是空的時，第一次呼叫模型前的等待從約 620ms 降到約 5ms；有資料時從約 615ms 降到約 310ms，embedding 從每回合 2 次降到 1 次。

#### 串流與打字不卡
- 串流事件每個畫面影格只套用一次，不再每個 token 重繪一次。
- 已完成的回合是 memo 元件，串流新回覆或打字時不會重繪。
- 輸入框和對話列表的搜尋框各自管理狀態，打字只重繪自己。
- 串流中的 Markdown 依空行（程式碼區塊內的空行除外）切成段落。已完成的段落只渲染一次，只有最後一段每 120ms 重新渲染；原本是整篇回覆每 120ms 重跑一次 Markdown、語法高亮和清理。
- 自動捲動只在讀者停在底部時才跟著；串流中每個影格最多捲一次，回合結束後內容晚一點才渲染完也會補捲。往上捲看舊訊息時不會被拉回底部。
- 實測（Chromium，CPU 降速 4 倍，150 回合的對話，串流 6000 token 的回覆）：
  - 長任務從約 43 次、3.7 秒降到 13–22 次、1.1–1.6 秒。
  - 串流中打字的延遲：p50 從 55–91ms 降到 30–38ms，p95 從 90–140ms 降到 51–67ms。
  - 閒置時打字的延遲：p50 從約 31ms 降到約 17ms。

#### 載入更少資料
- 回合結束後只抓這回合新增的訊息（`GET /api/conversations/:id/messages?since=`）。原本每回合都重抓整段對話。
- 對話列表只回傳列表需要的欄位，不含滾動摘要等大欄位。

#### 測試
- 新增 `test/retrieval.integration.test.ts`：驗證空的時候不做 embedding、有資料時只做一次，並檢查等待時間上限。
- 新增 API 測試：`?since` 與精簡的對話列表。
- 新增前端測試：串流分段和用量加總。
- 伺服器 128 項、前端 21 項通過。

---

### 上下文壓縮、模型參數、專案資料夾

#### 上下文自動壓縮
- 每個模型有上下文窗口（供應商設定可填，沒填就依模型名稱推測，例如 Claude 200K、Gemini 1M、DeepSeek 128K）。
- 每次呼叫後用供應商實際回報的 input tokens 校正估算；下一次呼叫預估會超過窗口的 90%（設定可調 50–98%）時，先讓模型把較早的步驟寫成摘要（目標、已完成、事實、決定、剩下的工作），使用者這回合的原始需求原文保留，再用摘要取代舊內容。
- 摘要存進對話（role `summary`），之後的回合直接從摘要接著跑，不會又把整段歷史塞回去。
- 聊天畫面顯示「Context compacted 117K → 9K tokens」，可展開看摘要；執行中也會即時出現。
- 摘要失敗或供應商回報超長時，才退回截短舊工具輸出；字元預算改成選填（0 = 依 token 窗口）。

#### 規範模型行為
- 設定新增「Rules for every agent」：全域規則加進每個 Agent 的系統提示。
- 系統提示改成疊加：Agent 自己的提示（沒有就用預設身分）→ 全域規則 → 專案指示。之前 Agent 有提示時專案指示會被丟掉。

#### 模型參數
- 溫度、Top P、推理強度（reasoning effort）、思考預算（thinking budget）可在設定、專案、Agent、對話四層設定，逐欄位繼承，最具體的一層優先；聊天頁標題列有「Parameters」。
- 各家只送支援的參數：OpenAI o 系列／GPT-5 送 `reasoning_effort` 不送溫度；Claude 開思考時送 `thinking`、自動調高 `max_tokens`、不同時送溫度和 top_p，並回傳帶簽章的 thinking 區塊（多步工具呼叫必要）；Gemini 3 用 thinking level、2.5 用 thinking budget。

#### 用量顯示
- 每輪回覆下方顯示步數、輸入／輸出 tokens、花費和這輪最後一次呼叫的上下文使用率（例如 context 9.5K / 128K）。執行中不即時跳數字。

#### Python 不用開瀏覽器
- `code_run` 的 Python 改在伺服器用 Pyodide 執行，每次一個新的子程序：Node permission 模式（只能讀 Pyodide 檔案、只能寫套件快取、不能開程序或 worker）、禁止字串產生程式碼（Python 透過 `js.eval` 碰不到 Node）、網路只允許 Pyodide 套件 CDN、擋 `process.kill` 等、逾時與記憶體上限。numpy、pandas 等照常依 import 自動載入。
- 伺服器沒有 Pyodide（或設 `CODE_RUN_PYTHON=browser`）時才交給開著的分頁。Docker 映像加裝 `pyodide@0.27.2`。

#### 多實例
- 新增 `agent_runs` 表（migration 0015）：同一對話跨實例只能有一個執行、心跳判斷存活（30 秒沒心跳視為失效可接手）、停止請求透過資料表傳給持有執行的實例。
- 連到別台實例的使用者也能接回進度：每幾秒刷新已存的訊息、顯示待核准項目，跑完自動結束。

#### 專案資料夾
- 建專案時自動建立專屬資料夾 `projects/<名稱>-<id>`（名稱沒有英數字時用 `projects/<id>`），表單移除「檔案目錄」欄位；舊專案由 migration 0016 補上，沒資料夾的專案在 Agent 第一次用檔案工具時也會補上。
- 側邊欄移除 Files；每個專案卡片有「Files」，只列這個專案的檔案，上傳也放進專案資料夾，ZIP 下載只含該專案。

#### 其他
- MCP：同一回合內每個伺服器只連一次並重複使用（之前每次呼叫都重連），工具清單快取 60 秒。
- 子代理建立的對話不再出現在聊天列表。
- 自動記憶可選存放位置：專案內的對話存到專案（預設）、一律全域、或只存專案。

#### 測試
- 新增 `test/context-params.test.ts`、`test/context.integration.test.ts` 與 API 測試（多實例協調、專案資料夾、檔案依專案列出、子代理對話隱藏）、伺服器 Python 測試。伺服器 126 項、前端 17 項通過，typecheck、build 通過；Chromium 實際檢查聊天頁（壓縮卡片、用量列、Parameters 視窗）、設定頁、專案頁與專案檔案頁。

---

### 長任務與權限修正

#### 長任務不再幾步就停
- 步數上限不再寫死 12：預設聊天每回合 50 步、控制台／排程任務 100 步、子代理 20 步，都能在「設定 → Agent limits」調整（上限 1000），每個 Agent 也能設自己的步數。
- 用完步數時，最後會多呼叫一次模型（不帶工具）寫出「做了什麼、還剩什麼」，存進對話；聊天頁顯示「Continue」按鈕，回覆 continue 就接著做。之前停下時什麼訊息都沒寫，看起來像當掉。
- 模型輸出被 token 上限截斷時（finish_reason = length）會自動續寫；被截斷的工具呼叫不會帶著半截參數執行，而是請模型改小參數重試。之前會被誤判成「完成」。輸出上限可調（預設 8192）。
- 遇到 429、5xx、連線中斷會依 Retry-After／指數退避重試（預設 3 次）；上下文超長時先壓縮再重試一次。
- 回合內的上下文有預算（預設約 30 萬字元）：超過時先截短較舊的工具輸出，再清掉舊的推理內容，任務原文和最近幾步保持完整，工具呼叫配對不會被破壞。
- 跨回合歷史從 60 則提高到 200 則（可調），滾動摘要也會記下工具做過什麼，不只聊天文字。
- 模型呼叫最終失敗或被停止時，對話裡會留下一則說明，不再無聲結束。
- Gemini：保存並回傳 `thoughtSignature`，Gemini 2.5／3 思考模型多步工具呼叫不會在第二步被拒。
- DeepSeek、Kimi、Qwen 等 OpenAI 相容思考模型：工具呼叫回合會回傳 `reasoning_content`（官方 OpenAI 不送）。
- OpenAI o 系列／GPT-5：改用 `max_completion_tokens`、不送 temperature。

#### 背景執行
- 聊天回合改由伺服器持有：關掉分頁或斷線只是離開，任務繼續跑；重新打開對話會自動接回進度（`GET /api/chat/stream/:id`）。「Stop」按鈕才會真的停止（`POST /api/chat/stop/:id`）。可在設定關閉「斷線後繼續」。
- 同一個對話正在跑時不能再開第二個回合（409）。
- 控制台可以取消「執行中」的任務；排程任務改用設定裡的任務步數或 Agent 自己的步數，用完步數時結果會註明。
- 執行中任務多久沒結束算中斷，改成 `STALE_TASK_MINUTES`（預設 360 分鐘）。
- 這些背景功能需要 Docker／Node 單一程序部署；Vercel 的 `maxDuration` 提高到 300 秒，DEPLOY.md 說明各平台的時間限制。

#### 權限
- 新增 **Root（無人值守）** 模式：所有工具（含 dangerous、MCP、未知工具）直接執行，不建立核准、不等人；`ask_user` 直接請模型自行判斷並記下假設。SSRF 防護、金鑰網域綁定、花費上限照常生效。選擇時會跳確認。
- 模式說明和實際行為對齊，設定、專案、Agent、聊天頁共用同一個選單與說明：
  - Ask：讀取、搜尋直接跑；寫檔、執行程式、網路請求、刪除、MCP 要核准。
  - Auto：讀寫直接跑；dangerous 工具（web_fetch、http_request、刪除）仍要核准（之前寫成「Allow all tools」）。
  - Read-only（原 deny）：只能讀取與搜尋（之前寫成「Deny risky tools」，實際連寫入都擋）。
- 專案新增「Inherit」並設為預設：之前專案一定有模式，全域設定在專案裡永遠不生效。
- 優先順序：對話 → Agent → 專案 → 全域設定，每一層都能 Inherit。
- Agent 可設自己的權限（例如只讓夜間排程 Agent 用 Root，平常聊天仍是 Ask）。
- 聊天頁標題列可直接切換這個對話的權限。
- 用選單選模式時會清掉舊的規則政策，避免選了模式卻被舊政策蓋掉。
- 資料表預設值由 `auto` 改成 `inherit`，和 API 一致（migration 0014）。
- 子代理改為 inherit 父對話政策，且子代理的核准／提問會顯示在父對話的聊天畫面，不再只出現在控制台收件匣。

#### 其他
- 排程搶占比對時間改用毫秒精度，避免資料庫寫入的時間（微秒）永遠比對不上而不執行（原本失敗的測試）。

#### 測試
- 新增 `test/long-tasks.test.ts`、`test/long-tasks.integration.test.ts` 和 API 測試（斷線續跑、接回、停止、權限繼承）。伺服器 110 項、前端 17 項全部通過，`pnpm typecheck`、`pnpm build` 通過；用 Chromium 實際開設定頁、專案頁、聊天頁確認新選單與切換正常。

---

## v0.5.3（2026-12-26）

### 修正
- 直接用 IP 加埠、沒有 HTTPS 連進來時，登入 cookie 被瀏覽器丟掉，一直回到登入頁。現在 cookie 只在瀏覽器真的用 HTTPS 時才標成 Secure（看 X-Forwarded-Proto）。
- 埠不再寫死 3000：讀 `PORT`，沒有就讀面板給的 `SERVER_PORT`（Pterodactyl、Pelican），都沒有才用 3000。Docker 健康檢查和 docker-compose 的埠對應也跟著變數走，改埠不會再被判成不健康。
- 用 HTTPS 反向代理、不同網域重跑整套瀏覽器測試（設定密碼、登入、對話、工具、檔案、A2A），全部通過；失敗的只有本機環境本來就連不到的 DuckDuckGo 和兩個測試腳本本身的判斷問題。

---

## v0.5.2（2026-12-26）

### 修正
- 部署在反向代理或雲平台後面（Render、Railway、Zeabur、Cloudflare Tunnel、Nginx 等）時，設定密碼、登入和所有儲存動作都會出現「Cross-origin request rejected.」。原因是防跨站檢查拿瀏覽器的網址和伺服器內部看到的網址比，兩者不同就拒絕。現在改成和瀏覽器實際連的網域（Host / X-Forwarded-Host）比對，不需要設定任何變數；其他網站發來的請求照樣擋下。已加測試。

---

## v0.5.1（2026-12-26）

### 部署設定全部放到根目錄
- `Dockerfile`、`docker-compose.yml` 移到根目錄，任何 Docker 平台（Render、Railway、Fly.io、Koyeb、Coolify、Zeabur…）都能直接偵測，不用指定路徑。`docker compose up -d` 直接用 GHCR 上的映像，會讀根目錄的 `.env`。
- 新增 Cloudflare Workers（`wrangler.toml` + `worker.ts`）、Vercel（`vercel.json` + `api/index.mjs`）、Netlify（`netlify.toml` + `netlify/functions/`）的現成設定，匯入倉庫就能部署。Netlify 和 Cloudflare 會每分鐘自動跑排程；Vercel 免費方案的 cron 一天只能一次，DEPLOY.md 說明用外部 cron 呼叫。
- 新增 `DEPLOY.md`：每個平台的步驟和需要的變數，包含 Windows 產生金鑰的指令。
- 移除 `platform-docker/` 資料夾。

### 修正
- Cloudflare Workers 之前其實跑不起來：伺服器打包的開頭用了 `import.meta.url`，Workers 上是 undefined，一載入就崩潰。已修正，並用真的 Neon 資料庫在本機 Workers 執行環境實測：健康檢查、首次設定密碼、版本檢查、建立對話都正常。
- Netlify 打包時找不到 `quickjs-emscripten`（JS 執行工具用的），函式一載入就會失敗。新增 `.npmrc` 讓它能被打包進去，已實測打包後的函式可以啟動，JS 執行也正常。

---

## v0.5.0（2026-12-26）

### A2A 可以被其他 Agent 呼叫
- 控制台的每個 Agent 多了「Expose via A2A」：按下後產生一組權杖（只顯示一次），並給出 A2A 網址與 Agent Card 網址。其他支援 A2A 的 Agent 用這個網址和權杖就能呼叫它。
- 支援 `message/send`、`tasks/get`、`tasks/cancel`；Agent Card 在 `/api/a2a/<agent>/.well-known/agent-card.json`。呼叫會以控制台任務執行，危險工具一樣要你核准。
- 「New A2A token」換一組權杖，「Stop A2A」停止對外。不需要新增任何環境變數。
- 實測：OrbitMind 自己當外部 Agent，用 a2a_call 呼叫自己公開的 Agent，來回成功。

### 版本號
- 版本寫在各個 package.json（目前 0.5.0），設定頁標題下方顯示目前版本，並和 GitHub 上最新的 Release 比對，顯示是否為最新版（每 6 小時檢查一次，也可以按「Check now」）。
- 比對用的倉庫取自根目錄 package.json 的 `repository` 欄位。

### Docker 建置
- 新增 GitHub Actions：推送 `v*` 標籤時自動建置 Docker 映像（amd64 與 arm64）推到 GHCR，並建立 GitHub Release，內容取自本檔對應版本的段落。
- 新增 `.dockerignore`，建置時不會把 node_modules 和 dist 送進去。

---

## v0.4.0（2026-12-26）實機逐項驗收與修正

### 實測發現並修好的問題
- **知識庫從來沒有自動帶進對話**：「啟用 / Top K」設定其實沒有作用，只有模型主動呼叫 kb_search 才查得到。現在每次對話都會自動檢索相關片段（附檔名），預設開啟。
- **沒有設定 S3 時，檔案上傳、備份、圖片生成全部失敗**：現在改存到工作區磁碟（`/workspace` volume），Agent 的檔案工具碰不到存放區。
- **MCP 連不到本機或區網的伺服器**（被 SSRF 防護擋下，自架的 MCP 常在 localhost 或 docker 內網）：MCP 是擁有者設定的，現在預設允許；要擋的話設 `MCP_BLOCK_PRIVATE=true`。
- **DuckDuckGo 在雲端主機常被機器人檢查擋下，卻顯示「沒有結果」**：現在會明確說被擋，並提示改用 SearXNG、Tavily 等；設定頁的搜尋「測試」按鈕在 0 筆結果時也會顯示失敗。
- **todo 工具的參數沒有定義欄位**：模型不知道要填什麼，結果清單只剩空白項目。已補上 schema，常見寫法也能接受。
- **重新產生或編輯重送時，舊回覆還留在畫面上**：現在會先隱藏被取代的那段。
- Agent 和專案的模型欄位改為下拉選單（只列出已啟用的模型），跟聊天頁一致。

### 實測通過
對話（串流、推理、工具卡片、行內核准、ask_user、重新產生分支、編輯、匯出、切換模型、重新整理後保留、停止）、知識庫（txt/md/docx/pdf 上傳、自動檢索、kb_search）、記憶、技能、專案（指令、專屬檔案資料夾）、檔案（上傳、Agent 寫入的檔案）、控制台（Agent、任務執行完成）、排程（到時間自動執行 Agent）、群組對話、MCP（工具箱對外提供，自己連自己呼叫成功）、保管庫、用量、備份與還原、Python（Pyodide）、JavaScript（QuickJS）、web_fetch、圖片生成、Embedding 設定、重新嵌入、SearXNG 搜尋。

### MCP / A2A 權杖直接貼上
- 新增 MCP 伺服器、新增遠端 Agent（A2A）時，權杖直接貼在表單裡即可，伺服器會自動加密存進保管庫（綁定該網址的主機），之後不會再回傳。不用再先到保管庫建立、再填名稱。

### 服務供應商調整
- 搜尋移除 Brave（要信用卡驗證）和 Bing（Bing Search API 已在 2025-08-11 停止服務）。Embedding 移除 Ollama。以前存了這些選項的設定會自動退回預設值。
- 搜尋、Embedding、Rerank、圖片的 Base URL 改成有標題的欄位，空白時直接顯示預設網址；填 `https://xxx/v1` 這種帶版本的網址也不會重複變成 `/v1/v1`。
- API Key 直接貼上，自動加密存進保管庫，不用再先建保管庫項目。

### 檔案預覽與打包下載
- 檔案頁每個檔案多一個「Preview」：圖片直接顯示；PDF 用 pdf.js 逐頁畫出來（手機瀏覽器也能看）；Markdown 排版後顯示；文字和程式碼原樣顯示。
- 右上角「Download all (.zip)」把所有檔案打包成一個 zip 下載（本機工作區和 S3 的檔案都包含）。
- API Key、權杖、保管庫內容不再限制長度。
- 修正：上一版 shared 的語系檔有重複的鍵，會讓 `pnpm build` 失敗。

### 頁面捲動
- 修正：主要內容區原本設成不能捲動，設定、檔案、控制台等較長的頁面用滑鼠滾輪捲不下去。現在可以正常捲動。
- 設定頁的標題列（含 Save）固定在頂部，捲到哪裡都按得到。

### 手機版
- 手機上側欄預設收起，左上角選單按鈕展開，點選頁面或旁邊空白處自動收起。
- 對話、群組對話的列表在手機上也預設收起，標題列左邊的按鈕可以展開；選一個對話後自動收起。
- 手機沒有滑鼠懸停，所以對話列表的改名和刪除按鈕在手機上直接顯示。
- 按鈕文字不再折成兩行；所有頁面在 390px 寬的手機上都不會超出畫面。

---

## v0.3.0（2026-12-25）補齊未完成功能

驗證：server 測試 87 項、web 測試 17 項全過（含真實 Postgres）；兩邊型別檢查、vite build 通過；打包後的伺服器實際啟動並提供前端與圖示。

### 串流回覆
- `POST /api/chat/stream`（SSE）：逐字輸出文字、推理過程、工具呼叫與結果、核准／提問、用量；關閉連線即中止。
- 聊天頁重寫：對話列表（搜尋、重新命名、刪除）、即時工具卡片（可展開輸入／輸出）、推理面板、行內核准按鈕與提問表單、停止按鈕。

### 可自訂供應商（設定頁 + 「測試」按鈕）
- **搜尋**：DuckDuckGo、SearXNG、Tavily、Serper、Google CSE、Exa、Jina、自訂 HTTP。
- **Embedding**：OpenAI 相容（含 vLLM、LM Studio 等）、Gemini、Cohere、Voyage、Jina、hash、自訂 HTTP；可指定維度；查詢與文件分開 input type；「重新嵌入」一鍵重建知識庫與記憶向量。
- **Rerank**：Jina、Cohere、Voyage、TEI cross-encoder、自訂 HTTP；Base URL 皆可覆寫。
- **圖片生成**：OpenAI 相容或自訂 HTTP；圖片存到物件儲存或工作區，在聊天中直接顯示。
- **聊天模型**：每個供應商可選 API 格式（OpenAI 相容／Anthropic／Gemini）與價格。
- 自訂 HTTP 範本：`{{query}}`、`{{texts}}`、`{{documents}}`、`{{prompt}}`、`{{key}}` 等變數，JSON 結果路徑（如 `data[*].embedding`）。

### 先前未實作，現已補上
- `ask_user`：Agent 會停下來等你回答（聊天中或控制台皆可回覆）。
- Python：`code_run` 的 `language: "python"` 在瀏覽器 Pyodide worker 執行（獨立 CSP、逾時會終止）。
- 群組對話：輪流、主持人指定下一位、辯論＋結論，支援 `@名稱`，串流顯示。
- 對話分支：編輯訊息、重新產生、切換分支（‹ 1/2 ›）；送給模型的歷史只取目前分支。
- 匯出 Markdown／JSON。
- 知識庫：瀏覽器端解析 PDF（pdf.js）、DOCX（mammoth）、HTML、程式碼與文字檔；可多檔上傳；區塊大小與重疊可設定。
- 記憶：自動擷取事實（去重）、長對話滾動摘要。
- A2A 遠端 Agent：讀取 agent card、`message/send`、輪詢 `tasks/get`；Agent 用 `a2a_call` 呼叫。
- MCP 伺服器工具箱：挑選工具開放給外部 MCP 客戶端，Bearer 權杖（只顯示一次、可輪替）。
- MCP 用戶端：建立時自動列出工具、重新整理、啟用／停用、存取權杖從 vault 讀取。
- 專案：編輯／刪除、專屬檔案空間資料夾、「在專案中開新對話」。
- 檔案：大檔分段上傳（需儲存桶 CORS 開放 ETag）、刪除、版本歷史與還原。
- 排程：可指定 Agent 與提示詞（原本建立的排程不會做任何事）、顯示下次執行、啟用／停用、刪除。
- 控制台：Agent 編輯（模型、系統提示詞、工具白名單）、任務結果與相依、遠端 Agent。
- 管理頁：稽核紀錄。
- 設定頁原本沒有路由（進不去），現已加入導覽列並重寫。
- Logo 與圖示：新設計的 icon.svg、logo.svg、favicon.ico、PWA 192/512、maskable、apple-touch-icon。

### 升級注意
- 新增 migration `0012`（自動執行）。
- 換了 embedding 模型或維度後，請在設定頁按「重新嵌入」。
- 大檔分段上傳需要物件儲存的 CORS 設定 `ExposeHeaders: ETag`。
- Python 需要瀏覽器能連到 cdn.jsdelivr.net，且要有開著的 OrbitMind 分頁。

### 設定頁小修（2026-12-26）
- 供應商選單顯示易懂名稱（例：「DuckDuckGo（免金鑰）」「自動（沿用聊天供應商的 embedding 模型）」），不再是原始代號。
- 模型供應商欄位與自訂 HTTP 標頭加上標籤，填入值後仍看得出每欄是什麼。

### 移除中文介面（2026-12-26）
- 介面恢復為僅英文：移除 zh-TW 語系檔、設定頁的語言選單與瀏覽器語言偵測；`Locale` 型別回到 `"en"`（保留 `registerLocale` 以便日後擴充）。

### 模型供應商設定簡化（2026-12-26）
- 每個供應商只有：名稱、Base URL、API key、啟用的模型。
- API key 直接貼上，儲存時自動加密進保管庫（綁定 Base URL 的主機），設定 API 不會回傳金鑰，只回 `hasKey`。
- 「Fetch models」自動從供應商拉取模型清單（OpenAI 相容 `/models`、Anthropic、Gemini），勾選要啟用的模型；拉不到時可手動輸入。已存的 key 可直接用來重新拉取。
- API 格式依 Base URL 自動判斷（anthropic / generativelanguage / 其他皆視為 OpenAI 相容）。
- 預設模型與聊天頁的模型改為下拉選單，只列出已啟用的模型。
- 移除供應商的 ID、API 格式、價格、embedding 模型欄位（舊設定中的值仍保留、仍生效）。

---

## v0.2.0（2026-12-25）程式碼審查修正

依審查報告由嚴重到低風險全部修復。驗證結果：
- `server` 型別檢查通過，測試 77 項全過（含真實 Postgres + pgvector + pg_trgm 的整合測試：全新資料庫遷移、驗證、核准流程、排程、任務、KB、記憶、備份還原）
- `web` 型別檢查與 `vite build` 通過，Markdown XSS 測試 10 項全過
- 打包後的 `server/dist/index.js` 實際啟動、遷移、提供前端，並確認未登入會回 401、路徑穿越會回 404、回應帶 CSP

### 🔴 嚴重

| # | 問題 | 修復 |
|---|---|---|
| 1 | API 完全沒驗證 | 新增 `authMiddleware`，保護所有 `/api/*`（白名單只有 health 與 auth 端點）；JWT 綁定密碼指紋，改密碼會讓所有舊 session 失效；登入失敗指數退避；非同源的寫入請求一律 403（CSRF） |
| 2 | 密碼雜湊外洩、可被覆寫 | `GET /api/settings` 移除 `ownerAuth`；`PUT` 改成 zod `.strict()` 驗證後合併，不能設定 `ownerAuth`；新增 `/api/auth/password` 改密碼端點；`/setup` 用 `ON CONFLICT DO NOTHING` 防止競態 |
| 3 | `/api/chat/run` 任意執行工具 | 權限只從已儲存的 對話→專案→全域 policy 取得，忽略請求帶的 `permissionMode` |
| 4 | 核准形同虛設 | 新增 `approvals.ts`：寫入 approvals 表、等待擁有者核准或逾時（逾時=拒絕、狀態改 expired）；MCP 工具改走同一套 `gateTool`；subagent 繼承父 policy，深度上限 2 |
| 5 | 全新部署起不來 | 新增 `0000_base_tables` 建立所有表；每個 migration 拆成單句（相容 Neon HTTP）；失敗會指出是哪一句 |
| 6 | 聊天 XSS | 改用 marked + DOMPurify + highlight.js + KaTeX + Mermaid（strict）；只允許 http(s)/mailto/相對連結；外部連結加 `noopener`；回應加 CSP |
| 7 | SSRF 可繞過 | 新的 `safeFetch`：手動跟隨轉址並逐跳檢查、undici 連線時再次檢查 DNS（擋 rebinding）、補齊 IPv4-mapped／NAT64／6to4／多播／保留網段、回應大小上限、`ALLOW_PRIVATE_NETWORK` 在 production 無效 |
| 8 | Secret 沒有網域限制 | 至少綁一個網域才能建立；空清單永遠不注入；回應中的密鑰值會被遮蔽；帶密鑰的請求拒絕跨來源轉址 |

### 🟠 高

| # | 問題 | 修復 |
|---|---|---|
| 1 | 前後端契約不符 | ChatPage 改送 `prompt`、用 `navigate` 建立新對話、完成後從伺服器重新載入訊息（含工具卡片、推理）、顯示錯誤、可中止；另外修了 KB 上傳（原本送 `chunks`）、備份列表（`key` vs `storageKey`）、設定頁會清掉其他設定、技能新增（原本只 update）、上傳按鈕包在 label 裡點不開 |
| 2 | 備份不能用 | 明確的表名對照（啟動時自檢）、還原依 FK 順序、pg 下包在交易內、先自動做一份安全備份、時間欄位還原成 Date、重建 pgvector 欄位、只能還原已登記的 backups key |
| 3 | 多輪 tool calling 失敗 | 統一的 `ChatMessage`（tool_calls / tool_call_id）；OpenAI 帶 `stream_options.include_usage` 並讀到 `[DONE]`；Anthropic 送 tools、解析 tool_use／input_json_delta、合併角色、正確 usage；Gemini 用 functionDeclarations／functionCall／functionResponse 與 systemInstruction；共用 SSE 解析器 |
| 4 | 歷史取錯段 | 取最新 60 則再反轉；自動修復孤兒 tool 訊息 |
| 5 | 預設模型用不到 | `resolveModel`：覆寫→agent→對話→專案→全域預設，支援 `provider:model` |
| 6 | 排程器 | 建立時計算 `next_run` 並驗證；用條件式 UPDATE 認領（不需 session lock，Neon/pg 都正確，測試驗證兩個並發 tick 只會跑一次）；重寫 cron：標準 Sunday=0、7=週日、名稱、dom/dow OR、依時區星期、DST 前進／回撥處理、逐日掃描（稀疏排程毫秒級） |
| 7 | 任務佇列沒人執行 | 排程 tick 會認領 queued 任務（依相依、優先序、per-agent 併發上限），透過 agent loop 執行並寫回結果；重啟遺留的 running 任務會標為失敗；可取消；優雅關機會等待 |
| 8 | 用量與花費上限無效 | 每次 LLM 呼叫寫入 usage（依 provider `pricing` 算成本），每步之前檢查上限；月份查詢補上上界 |
| 9 | KB 英文搜不到 | 入庫與查詢用同一個 tokenizer（英文字＋CJK bigram）；查詢會產生 embedding；真正的 RRF（兩路各自排名、k=60、FULL OUTER JOIN）；範圍＝全域＋專案；任意維度向量＋384/768/1024/1536 的分維度 HNSW 索引；批次寫入；失敗會清掉孤兒文件；可選 reranker |
| 10 | 缺 `pg`、無 lockfile | 加上 `pg`、`undici`，產生 `pnpm-lock.yaml`，Dockerfile 只用 `--frozen-lockfile` |

### 🟡 中

- 路徑檢查改用 `path.relative` ＋ realpath（擋 `/workspace-evil` 與 symlink 逃逸），`.versions/` 保留不可直接存取
- Dockerfile 建立 `/workspace` 並交給 `node` 使用者；執行階段只帶需要的模組；compose 必填變數缺少時直接報錯
- `config.ts` 啟動檢查：`SESSION_SECRET`／`ENCRYPTION_KEY` ≥ 32 字元
- CORS 預設同源，只對 `WEB_ORIGIN` 白名單開放
- 所有寫入端點用 zod 白名單驗證（不能塞 `id` 等欄位）
- MCP：補上 `initialize` 握手與 `Mcp-Session-Id`；SSE 傳輸改成從串流收回應；工具名稱去衝突並保存遠端真名；token 從 vault 讀取；OrbitMind 自己的 MCP server 掛在 `/api/mcp-server`（需登入、走核准）
- 檔案版本：覆寫／編輯／刪除前快照到 `.versions/`，新增版本列表與還原 API
- memory：儲存時產生 embedding，依範圍（全域／專案／對話）做向量搜尋，退回關鍵字
- 前端以 `/api/auth/status` 判斷登入，401 自動回到登入畫面
- Workers：多輸出 `dist/app.js`，wrapper 含 migrations 與 Cron Trigger
- Neon 新版驅動改用 `sql.query()`

### ⚪ 低

- 測試修正（migration id）並新增：安全、cron、adapter、API 整合、任務／KB／記憶、MCP 雙傳輸 e2e、前端 XSS
- schema 與遷移對齊（`0011`），補上索引
- 移除重複的 `nextCronRun`；Intl 用 `hourCycle: "h23"`
- `objectUrl` 逐段編碼並驗證 key；上傳 key 限制在 `files/` 下
- 移除 `code_run_outputs/` 和重複的 `workspace/` 資料夾
- QuickJS 的 `console.log` 輸出全部參數、限制輸出量與堆疊；web_search 按結果區塊解析
- server `tsconfig` 改為 Bundler 解析（原本型別檢查會報上百個錯）
- 靜態檔：正確處理編碼路徑、缺少的資源回 404、assets 長快取、PWA 不攔截 `/api`
- README／ARCHITECTURE 改成與實作一致（移除未實作的 Pyodide、PDF/DOCX 等說法）

### 升級注意

- `.env` 的 `SESSION_SECRET`、`ENCRYPTION_KEY` 必須 ≥ 32 字元，否則不會啟動
- 既有 vault secret 若 `allowedDomains` 為空，將無法再被注入，需要重新綁定網域
- 每週排程格式為 `DOW HH:MM`（0=週日），cron 的星期改為標準語意（原本會差一天）
- 對話預設 `permissionMode` 為 `inherit`（沿用專案／全域設定）
- 啟動指令：`docker compose up --build -d`
