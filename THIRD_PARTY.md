# 第三方元件

程式以 Node.js 的 net、tls、http、http2 和 stream 模組執行。WebSocket frame 與 Upgrade 握手由下列隨附 JavaScript 套件處理。版本已固定，建置時無需連至 npm。

| 套件 | 版本 | 授權及來源 |
|---|---|---|
| websocket-driver | 0.7.5 | Apache-2.0 · https://github.com/faye/websocket-driver-node |
| websocket-extensions | 0.1.4 | Apache-2.0 · https://github.com/faye/websocket-extensions-node |
| http-parser-js | 0.5.10 | MIT · https://github.com/creationix/http-parser-js |
| safe-buffer | 5.1.2 | MIT · https://github.com/feross/safe-buffer |

各套件隨附的授權與著作權聲明位於 `vendor/node_modules/<name>/LICENSE*`。Apache 授權全文位於 `vendor/Apache-2.0.txt`。Linux 發行包另附其 Node.js runtime 的完整授權聲明。
