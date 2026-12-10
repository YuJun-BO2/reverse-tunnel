# WSS reverse tunnel

將 VM 上一個固定的 loopback HTTP 服務發布到自己的 HTTPS 網域，並可依路由表映射任意 TCP／UDP port（公開 port 可與 VM 內部 port 不同號）。VM 只主動連到環境指定的 HTTP CONNECT proxy。公開入口預設為 443。若 proxy 政策和 relay 都允許，將 `RELAY_PORT` 改成 1234 即可使用 `wss://relay.example.net:1234/tunnel`。

## 架構與協定

```mermaid
flowchart TB
    Browser["外部瀏覽器"] -->|HTTPS| Edge["Caddy 或 relay 自管 TLS"]
    Edge --> Relay["relay 的 HTTP 請求處理"]
    VM["VM tunnel client"] -->|"主動 CONNECT 網域與 port"| Proxy["egress HTTP proxy"]
    Proxy -->|"轉送 TLS，建立 WSS"| Edge
    Relay -->|"沿現有 WSS 開 HTTP/2 stream"| VM
    VM -->|"固定 HTTP 目標"| Local["127.0.0.1:8080"]
```

1. client 將 `CONNECT relay.example.net:443` 或選定的 port 送給 proxy。只有 proxy 端點需要本機網路堆疊定位。client 從不查詢 relay 網域的 IP，也沒有直連備援。
2. CONNECT 回 200 後，client 在**同一個 socket** 上建立 TLS 1.2 以上的連線，使用 relay DNS 名稱作 SNI 並驗證憑證鏈與主機名。接著對 `/tunnel` 做 WebSocket Upgrade，在 TLS 內送出 `Authorization: Bearer …`。proxy 的 Basic 認證僅附於外層 CONNECT。
3. 兩端協商 `loopback-mux.v2`（v2 新增 raw TCP／UDP stream；兩端必須同時升級，v1 peer 會在 subprotocol 檢查被明確拒絕，不會半通）。WSS 內承載一條 HTTP/2 session。relay 是內層 HTTP/2 的請求端，VM 是內層的服務端。每個公開請求有自己的 stream ID、流量控制、取消與結束狀態。雙方用 HTTP/2 PING/ACK 檢查完整資料路徑。
4. HTTP stream：client 將方法、原始 path/query、端到端 headers 和 body 轉交一個固定服務，將狀態碼、端到端 headers 和 body 串流送回。TCP／UDP stream 以內部 header 標記協定與公開 port（公開 HTTP 入口會剝除訪客偽造的同名 header），client 查自己的路由表 allowlist 後才 dial `127.0.0.1:<local>`。保留公開 Host（含自訂 port）、應用程式的 Authorization、重複的 Set-Cookie 以及壓縮後的內容。連線層 headers 會逐跳重建。response headers 立即送出；串流結尾有內部完成記號，能識別 body 傳到一半的斷線。

採用 Node.js 是為了直接使用已實測的 HTTP/2 實作、TLS 與具背壓的串流。每個角色各有一個約 119 MiB 的 Linux 單檔執行檔，內含 runtime。發行包的 ELF 動態連結系統函式庫，另有檢查 fully static 成品的建置目標。一般執行不使用 npm，也不需 VM 安裝 Node.js、建立 TUN 介面或取得網路 capabilities。

## 快速部署

Linux x86_64 發行包解壓後包含 `relay`、`client`、`examples/`、`tools/live-soak.sh`、授權與 SHA256SUMS。將 relay 放在公網主機、client 放在 VM。以下命令的相對路徑都從解壓目錄起算。若從原始碼執行，將 `./relay`、`./client` 分別換成 `node relay.js`、`node client.js`。

**1. 準備共享 token。** 在任一可信主機執行一次，將同一份檔案經既有密鑰管道放在兩端，只讓執行帳號讀取。在兩端分別產生會得到不同密鑰。

```sh
umask 077
openssl rand -hex 32 > tunnel.token
```

**2. 選一種 TLS 終止方式。**

| | 既有 Caddy | relay 自管 TLS |
|---|---|---|
| 公開監聽 | Caddy 接收瀏覽器和 WSS，relay 綁 `127.0.0.1:9000` | relay 直接監聽公開 TCP port |
| 憑證 | Caddy 管理憑證 | 提供 PEM full chain 和私鑰；換證後重啟 relay |
| TLS 解密處 | Caddy 到 relay 的最後一跳限於同機 loopback | relay 程序 |
| Forwarded 標頭 | Caddy 從實際連線重設來源 IP 和協定 | relay 使用 TLS socket 實際來源，忽略外部提供的值 |
| 適用部署 | 443 已由 Caddy 使用 | 可獨占某個 port，且有自己的憑證及私鑰 |

**Caddy。** 在 `examples/relay-caddy.json` 及 Caddy 設定中使用自己的 relay 網域。可用 `RELAY_DOMAIN` 和 `RELAY_PORT` 覆寫兩者，但由服務管理器啟動的 Caddy 需要在自己的服務環境設定這些值；直接在站台區塊填入實際網域、port 也可以。下面以 443 為例。

```caddyfile
relay.example.net {
    reverse_proxy 127.0.0.1:9000 {
        header_up X-Forwarded-For {http.request.remote.host}
        header_up X-Forwarded-Proto {scheme}
        flush_interval 10ms
    }
}
```

隨附的完整 `examples/Caddyfile` 會將指定 listener 的協定設成 h1、h2。套進既有 Caddy 設定時，站台區塊獨立加入，listener 設定併入既有的全域區塊。這個範例假設 Caddy 是第一層公開入口，且與 relay 共用 loopback。請先驗證整份實際設定，再依公網主機原有方式 reload。

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
./relay --config examples/relay-caddy.json
```

**自管 TLS。** 將 `examples/relay-tls.json` 的網域和憑證路徑改成實際值，執行下列命令。TLS 模式預設監聽 `0.0.0.0:RELAY_PORT`。同一台主機上，若 443 正由 Caddy 使用，採用前一種部署，或給直接 TLS listener 一個可用的公開 port。

```sh
./relay --config examples/relay-tls.json
```

**3. 在 VM 前景執行。** 編輯 `examples/client.json` 的網域與本機服務位址，再使用原本注入 proxy 變數的 shell 啟動。可先從 VM 自己確認本機服務；這個本機檢查的 `--noproxy` 只用於 loopback。

```sh
curl --noproxy '*' --max-time 5 http://127.0.0.1:8080/
./client --config examples/client.json
```

兩端出現 `tunnel_online` 後，在外部瀏覽器開啟 `https://relay.example.net/`。VM 重啟後重新取得 client、token、設定檔與 proxy 環境，重跑同一行指令即可。Ctrl-C 或 SIGTERM 可關閉。程式不安裝背景服務。

**自訂 port。** 例如讓 Caddy 的站台位址成為 `https://relay.example.net:1234`，公網防火牆允許 TCP/1234，TLS 憑證涵蓋該網域。兩端均設定 `RELAY_PORT=1234`，relay 在 Caddy 後方仍可綁 9000。若由 relay 自管 TLS，省略明示的 `LISTEN_ADDR` 即會跟隨 `RELAY_PORT`。憑證驗證與認證順序相同。此 port 是手動設定的備援，client 每次只向設定的一個目的地送 CONNECT。實際放行單位可能是網域與 port 的組合。

## 設定

讀取優先序為「環境變數 → `--config FILE` 的 JSON → 預設值」。檔案路徑相對於程序的工作目錄。兩個程式均支援 `--help`。

| 變數 | 預設 | 用途 |
|---|---|---|
| `RELAY_DOMAIN` | 必填 | 兩端共用的 DNS 名稱，不含 scheme、port 或路徑；國際化網域用 ASCII/Punycode |
| `RELAY_PORT` | 443 | 1–65535，決定 CONNECT authority、WSS URL 與自管 TLS 的預設 port |
| `TUNNEL_TOKEN`、`TOKEN_FILE` | 擇一 | 程序先讀 token 值，缺省才讀檔；建議 32 bytes 隨機值轉 hex |
| `LOCAL_TARGET` | `127.0.0.1:8080` | 僅 client；允許固定的 `127.0.0.1:port` 或 `[::1]:port` |
| `LISTEN_ADDR` | Caddy 模式 `127.0.0.1:9000`；直接 TLS 模式 `0.0.0.0:RELAY_PORT` | 僅 relay；明文後端強制 loopback |
| `TLS_CERT_FILE`、`TLS_KEY_FILE` | 皆省略 | 兩者同時設定以啟用 relay 自管 TLS |
| `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` | client 必填其一 | 只從環境讀取，依表列順序，各自先大寫再小寫；支援 `http://`、`https://`、百分比編碼的 Basic 帳密。即使有 `NO_PROXY` 也必經 proxy |
| `NODE_EXTRA_CA_CERTS` | runtime 信任的 CA | 私有 CA 可在程序啟動前指定 PEM。TLS 仍驗證網域及憑證鏈 |
| `HANDSHAKE_MS` | 45000 | client 單次嘗試總期限，含 proxy TCP、CONNECT、目標 TLS、Upgrade、HTTP/2 SETTINGS；relay 也限制初始協商 |
| `PING_MS`、`PONG_MS` | 15000、10000 | 每輪 PING 的間隔與 ACK 等待期限。無聲斷線通常在約兩者總和內被識別 |
| `RETRY_MIN_MS`、`RETRY_MAX_MS` | 2000、60000 | 失敗後才開始等待；每輪自上限的 50–100% 抽取延遲，上限逐次加倍。穩定連線後重設 |
| `STREAM_IDLE_MS` | 90000 | 個別 stream、上游 socket 及 ingress 閒置讀寫保護；SSE 要在期限內送事件或註解 |
| `RESPONSE_HEADERS_MS` | 60000 | 從開啟請求開始等待最終 headers 的上限；長上傳或延後首包的任務需相應調整 |
| `MAX_STREAMS` | 64 | 各端可設 1–512，以協商後較低者限制並發；滿載時快速回 503 |
| `ROUTES_FILE` | 無 | 兩端共用的路由表 JSON（格式同 `examples/routes.json`）；或在 `--config` 內直接寫 `TCP_ROUTES`／`UDP_ROUTES` 陣列（環境變數則為 JSON 文字）。`ROUTES_FILE` 優先 |
| `ROUTES_LISTEN_HOST` | 自管 TLS 時同 `LISTEN_ADDR` 的 host；Caddy 模式 `127.0.0.1` | 僅 relay；TCP／UDP 公開 listener 綁定的 literal IP。Caddy 模式要公開映射時設 `0.0.0.0` |
| `UDP_IDLE_MS` | 60000 | UDP session 無流量回收期限 |
| `MAX_UDP_SESSIONS` | 256 | relay 同時 UDP session 上限（另受 `MAX_STREAMS` 約束） |
| `LOG_PATHS` | `/` | 逗號分隔、可公開記錄的固定 path，例如 `/,/healthz,/orders`。其他 path 以每次啟動更換金鑰的 HMAC 識別，query 一律省略 |

## TCP／UDP 路由表

在兩端的 `--config` 設定同一份路由表：`ROUTES_FILE` 指向共用 JSON，或直接在 config 寫 `TCP_ROUTES`／`UDP_ROUTES`。relay 依表在公開介面開 TCP listener／UDP socket；每條 TCP 連線與每個 UDP 來源 session 在既有 WSS／HTTP2 session 上開一條 stream，client 驗證 allowlist 後 dial `127.0.0.1:<local>` 雙向轉發（含背壓與 TCP half-close；本機無服務時快速斷開）。tunnel 斷線時 listener 保持綁定但新連線立即拒絕、進行中 session 中止，client 重連後自動恢復，不需重啟 relay。TCP／UDP session 與 HTTP 共用 `MAX_STREAMS` 並發上限；log 記錄 `tcp_open`／`tcp_close`／`udp_open`／`udp_close` 的 port、bytes、耗時與結束原因，不含 payload。

部署前可用 `--check-routes FILE` 離線檢查同一份 JSON，命令驗證後立即結束，不需 token 或網路。

```sh
node relay.js --check-routes examples/routes.json
node client.js --check-routes examples/routes.json
```

`examples/routes.json` 以 8443 作為 WSS 保留 port，包含下列三筆。兩端應使用相同檔案及相同的 `RELAY_PORT` 環境設定。

| 協定 | 公開 port | VM loopback port |
|---|---:|---:|
| TCP | 3000 | 4000 |
| TCP | 25565 | 25565 |
| UDP | 19132 | 19132 |

每筆僅接受 `public` 和 `local`，兩者都必須是 1–65535 的 JSON 整數。多個公開 port 可指向同一個本機 port。公開 port 在整份表內必須唯一，跨 TCP 與 UDP 也會檢查重複；比對 WSS port 時依序採用環境的 `RELAY_PORT`、檔案的 `RELAY_PORT`、預設 443。以逐筆列舉表示多個 port。主機名稱、IP、範圍字串、未知欄位與格式錯誤都會導致驗證失敗。

```mermaid
flowchart TD
    F["共用 JSON 路由表"] --> V["任一角色的離線驗證"]
    W["實際 WSS port"] --> V
    V -->|合法| OK["輸出各協定筆數，退出 0"]
    V -->|衝突或格式錯誤| ERR["輸出欄位位置，退出 1"]
```

檢查不需 tunnel token、proxy 憑證或網路。CLI 只輸出協定筆數、有效 WSS port 或錯誤位置。程式庫的查詢以協定和公開 port 精確比對；未列入表的組合回傳 `undefined`。執行時以 `ROUTES_FILE` 或 config 內的 `TCP_ROUTES`／`UDP_ROUTES` 載入同一份表；兩端不一致時 client 會拒絕表外路由。

### 服務曝露與協定限制

公開 listener 會將對應服務暴露給防火牆允許的來源，服務本身需要訪客認證。若程序以 loopback 重新連入本機服務，服務看到的來源是 loopback，用戶身分應由應用驗證。部署審查應分別核對 OCI 安全清單或 NSG 的有效入站規則，以及主機 iptables 的相應協定、公開 port 和允許來源。離線檢查不需變更任何防火牆規則。[OCI Security Rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm)

UDP datagram 以 2-byte 長度 framing 保留訊息邊界（上限 65507 bytes），依來源位址分 session，閒置逾 `UDP_IDLE_MS` 回收。由 TCP 承載時，遺失的 TCP 資料須重傳，後方資料會一起等待（head-of-line blocking）；共用連線上的不同流量也可能因此延遲，這不是原生 UDP。注意部分沙箱環境（例如 Muse VM）連 loopback 的 UDP `sendto` 都回 `EPERM`，此時 client 無法把 datagram 送進本機服務，UDP 映射在該環境不可用，log 會出現 `udp_close` 的 `send_failed`／`socket_error`。ICMP、broadcast、multicast、raw socket 與 PROXY protocol 均不在本版本的服務範圍。[RFC 9293](https://www.rfc-editor.org/rfc/rfc9293.html)

## 建置與測試

原始碼包已附 WebSocket 所需的四個相依套件。Node.js 24 LTS、GNU make 與測試用 OpenSSL CLI 即可執行下列命令，無須下載套件。測試只使用 loopback，臨時 TLS 憑證與測試密鑰每次重新產生。

```sh
make test
make bundle
./build/relay.cjs --help
./build/client.cjs --help
make soak
```

`make bundle` 產生兩個獨立的 JS 單檔，可由已安裝 Node.js 的主機直接執行。在 Linux x86_64 建置機上，Node.js 25.5 以上內建的 SEA packager 可將 runtime 一起包入 ELF，部署端不需安裝 Node.js。

```sh
make linux-amd64
TUNNEL_BIN_DIR="$PWD/build" node --test test/cli.test.js
```

若要完全靜態連結，需提供可運行、支援 `--build-sea` 且已靜態連結的 Linux x86_64 Node runtime，例如在相容的建置工具鏈中，由 Node 原始碼使用 `./configure --fully-static` 和 `make -j2` 建成。以下目標會實跑兩個入口，並以 `readelf` 拒絕含 ELF interpreter 或 DT_NEEDED 的輸出。

```sh
make static-linux-amd64 NODE=/absolute/path/to/static/node
TUNNEL_BIN_DIR="$PWD/build" node --test test/cli.test.js
```

隨附可執行檔使用 Node 24.22.3 的 SEA 格式，已在 Linux x86_64 實跑兩種部署拓撲。其依賴含 glibc（符號最高 GLIBC_2.28）、libstdc++、libgcc_s 等。可用 `ldd ./client` 檢查目標主機。此發行包的驗證範圍包含這組動態連結成品，完全靜態工具鏈及現有 Caddy 安裝需由部署主機驗證。

### 驗收

| 項目 | 如何判定 |
|---|---|
| proxy 與 DNS | 測試 client 使用保留的 `.invalid` relay 名稱，僅 mock proxy 知道映射。檢查帶認證的 CONNECT 目的地、443 / 1234、TLS 信任、錯誤 token 的 401；proxy 收不到 tunnel Authorization |
| HTTP 與串流 | PATCH + 二進位 body、百分比編碼 path、重複 query、HEAD/204、應用層 Authorization、多個 Set-Cookie、SSE 首塊、上游截斷與取消均有測試 |
| 一條 WSS 上併發 | 一條 SSE 保持開啟，24 筆請求各自得到正確回應，CONNECT 計數保持 1；另有下游停讀的大檔測試 |
| 故障與恢復 | 中止連線、雙向停止傳輸、上游故障及超時；驗證 502/503、斷線重連、後續請求與祕密未出現在 log |
| 31 分鐘長測 | `make soak` 用真實經過時間、帶認證的 proxy、7 秒 CONNECT 延遲、邏輯目的 port 1234。每 30 秒查一次，在滿 31 分鐘時再查；要求每筆內容正確且之前只有一次 CONNECT，之後主動切線，驗證 503 與重連後 200 |
| 程序與部署 | 另起 relay 和 client 程序，測直接 TLS 與「TLS 入口 → loopback relay」兩種拓撲。後者使用測試用入口模擬 Caddy 的契約 |

### 在你的實際 egress proxy 驗收

1. 選 VM 應用一個會回 200、含可辨識字串且不快取的小型健康頁（回應小於 64 KiB）。讓 relay 的 JSON stdout 附加寫入專用的 `relay.log`，等 `tunnel_online`。保留原有 TLS 驗證。
2. 在能讀取該 log 且能連到公開入口的 Linux 主機執行下列命令，並從外部瀏覽器另行確認一次實際頁面。腳本持續 31 分鐘，檢查 HTTP 內容及 log。觀測期間若重新建立、關閉 WSS 或重啟 relay，就不會算同一條長連線通過。

```sh
./tools/live-soak.sh https://relay.example.net/healthz expected-service-marker ./relay.log
```

3. 在維護時段做斷線測試。可用 shell 的 `./client --config examples/client.json & client_pid=$!` 啟動這一個待測 client。只暫停該 PID，讓 relay 的 PING 逾時；外部入口應回 503。恢復同一個程序後，等它退避並重新 CONNECT，公開入口應再度回 200。這能驗證 client 自動重連，無須變更 VM 網卡或防火牆。

```sh
# VM 上，client_pid 是這次驗收自行啟動的程序
kill -STOP "$client_pid"
# 等 relay 記錄 tunnel_offline，從外部請求應看到 HTTP 503
kill -CONT "$client_pid"
# 等兩端記錄 tunnel_online，再從外部請求驗證 HTTP 200 與健康頁內容
```

## 安全、可見性與限制

- 訪客可存取所發布應用的所有公開路由。共享 token 只認證連入的 tunnel client；如果頁面需要登入，在應用或 Caddy 資料路由設認證。保留 `/tunnel` 的 Bearer 握手。這種部署信任 relay、TLS 終止者、VM 及選定的本機服務。
- 每個 relay 僅接一個已認證 client，重複連線回 409。驗證先於 Upgrade，以固定長度雜湊與常數時間比較。持有 token 的人可在原 client 離線時冒充服務；輪替時更換兩份 token 並重啟兩端。
- 唯一服務在 client 啟動時綁定。公網訪客及 relay 都無法傳入 dial 地址。client 對每個請求檢查 authority、origin-form path 與方法，僅向固定 loopback IP/port 建立 HTTP 連線，保留 3xx 給瀏覽器自行處理。目標服務若本身提供 URL 抓取、管理介面或代理功能，其權限仍由該應用負責。
- 本版本提供 HTTP 服務發布與路由表內的 TCP／UDP port 映射。保留 `/tunnel`，拒絕資料面的 CONNECT、TRACE、absolute-form 與 Upgrade。HTTP trailers、上游 1xx、下游 WebSocket 升級、gRPC 及多租戶路由未納入協定。來源 IP 在 VM 端只會看到 loopback（TCP／UDP 無 X-Forwarded-For 等價物）。
- 外層 HTTP proxy 能看見目的網域、port、流量大小與時間。若它使用明文 HTTP 加 Basic 認證，到 gateway 的這一跳可見 proxy 認證；內層 tunnel token 與資料在完成驗證的 TLS 之內。信任庫若包含可進行 TLS 攔截的 CA，該 CA 的持有人也在信任範圍內。
- relay 重新產生 X-Forwarded-For/Proto/Host，移除訪客提交的 Forwarded 與 X-Forwarded-*。Caddy 模式信任同機 loopback 上的入口可正確重設來源資料；同機其他程序也能接觸此 listener。給不受信任的同機租戶使用時需隔離程序與 listener。
- JSON log 記錄事件、method、可公開的 path 或 path 識別值、status、完成狀態、耗時。缺省不輸出原始例外、query、headers、body、token 或 proxy URL。避免在外部 runtime、Caddy 或 service manager 開啟會輸出認證標頭的 debug/trace，勿將秘密加入 LOG_PATHS。若訪客在 headers 前取消，存取 log 使用本機記帳碼 499。
- 併發流量共用同一條 TCP 連線，具 stream 流量控制，但封包遺失、有限頻寬、網路 RTT 或 CPU 飽和仍影響整條連線。程式有限制並發及單筆 headers/WS message 的大小，body 使用串流。大上傳可能需要延長等待 headers 的期限。
- proxy 可能對 WSS Upgrade、idle 或連線總壽命有獨立政策。heartbeat 可以偵測失聯，重連可恢復**新請求**；在途請求不會重播，已送出的 headers 也無法改寫成 502。串流傳到一半失敗時會中止回應，客戶端應檢查讀取錯誤。
- 遇到無回應的連線會先等 heartbeat 或請求期限。已判定 client 離線的請求立即回 503。服務滿載也會回 503，body 分別是 `Tunnel offline` 與 `Tunnel busy`。VM 重啟後須重跑 client。
- 31 分鐘的定期探測涵蓋「有 heartbeat、偶有應用請求」的情況。若要找出數小時壽命上限或完全無應用流量的政策，需要延長實際觀測或另做只保留 heartbeat 的測試。

## 常見錯誤

| 現象／事件 | 排查 |
|---|---|
| `proxy_connect_timeout`、`proxy_denied` (407/403) | 確認有效的 proxy 環境變數優先序、帳密來源與目的網域/port 授權。若 CONNECT 核可較慢，調高 HANDSHAKE_MS。不要輸出環境變數內容 |
| CONNECT 200，但 `relay_tls_failed` | 確認該 port 上真的提供 TLS，憑證鏈、SAN、SNI 與時鐘正確。Apache 的一般 HTTP 200 只能證明該 HTTP 服務可達 |
| `websocket_failed` (401/409) | 401 檢查兩端 token 檔及中介層是否保留 Authorization；409 表示另一條已驗證 session 尚在線 |
| `websocket_failed` (400/404/其他) 或 handshake timeout | 檢查 Caddy 站台、原始 Host、`/tunnel` 路徑與 Upgrade 轉送；確認中介層允許 WSS |
| 公開頁回 421／503 | 使用設定的網域及 port；看 relay 是否已 `tunnel_online`、是否滿載或 heartbeat 判定離線 |
| 公開頁回 502 | 從 VM loopback 檢查本機服務、port、上游回應時間。若 headers 已送出，瀏覽器可能顯示下載或串流中斷 |
| SSE 第一筆很晚／規律中斷 | 應用應主動 flush；檢查 Caddy 或其他中介的緩衝，SSE 心跳也要符合個別 stream idle 設定 |
| 固定時間出現 `tunnel_offline` 後又上線 | 比對兩端時間戳、proxy 壽命/閒置限制及 Caddy reload 紀錄。短請求成功不代表長連線已獲准 |
| 單檔無法執行或找不到 loader | 檢查 `uname -m`、`ldd ./client`、glibc/libstdc++ 版本與執行權限，或使用靜態工具鏈重新建置 |

文件依據：[HTTP/2 與流量控制](https://www.rfc-editor.org/rfc/rfc9113.html) · [Node.js HTTP/2](https://nodejs.org/api/http2.html) · [Node.js 單檔應用](https://nodejs.org/api/single-executable-applications.html) · [Caddy reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。
