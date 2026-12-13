# 星宇銀色飛機模型 LINE 庫存通知

監控 béshopping 商品 DFB600109（A350-1000 1:200 銀色模型 B-58553）。程式每 10 分鐘用本機保存的登入狀態開啟商品頁。程式會在商品恢復可購買或庫存跨過下降門檻時發送 LINE 通知。讀不到商品狀態時，會在終端機顯示無法判定。

## 安裝

把程式和說明放在同一資料夾，使用 Node.js 22 以上。

```powershell
npm install playwright@^1.51.0
npx playwright install chromium
```

## 登入、選擇航班並驗證售完

1. 將下列設定加到專案的 UTF-8 `.env`。商品頁不顯示航班資料，可移除舊的 `STARLUX_FLIGHT_LABEL`。

~~~dotenv
CHECK_INTERVAL_SECONDS=600
~~~

2. 在 VS Code 終端機執行第一行。在新開的 Chromium 視窗登入 béshopping，選好要監控的航段並回到模型商品頁，再回終端機按 Enter。原本 Chrome 的登入狀態不會自動帶入。
3. 執行第二行，用保存的登入狀態查一次商品，確認輸出和你在商品頁上看到的庫存一致，例如「售完」。

~~~sh
node --env-file=.env starlux-stock-watch.mjs --setup
node --env-file=.env starlux-stock-watch.mjs --check
~~~

程式將 Cookie 和網站儲存資料保存在本機 `starlux-session.local.json`。請將這個檔案和 `.env` 留在本機並排除於 Git。登入過期、換航段或從舊版升級時，請重新執行 `--setup` 和 `--check`。程式使用保存的登入狀態查庫存，實際選定的航段請在網站上確認。

## 設定 LINE

1. 在 [LINE 官方帳號管理介面](https://manager.line.biz/) 建立官方帳號並啟用 Messaging API。
2. 在 [LINE Developers Console](https://developers.line.biz/console/) 開啟該 channel。在 **Messaging API** 分頁取得 Channel access token 並填入 `.env` 的 `LINE_CHANNEL_ACCESS_TOKEN`。在 **Basic settings** 分頁取得 **Your user ID** 並填入 `LINE_USER_ID`。若看不到該欄位，先將 Business ID 與個人 LINE 帳號連結。
3. 用個人 LINE 帳號加入官方帳號好友，然後測試並啟動。

```powershell
node --env-file=.env starlux-stock-watch.mjs --test-line
node --env-file=.env starlux-stock-watch.mjs
```

每次啟動監控，首次成功查詢商品後會發送一則 LINE，顯示商品頁標題第二個 `span` 的名稱和當下庫存。若頁面未提供第二個中文標題 `span`，使用銀色模型的中文名稱。庫存為 0 時顯示「目前已售完」。讀不到數量時會顯示「目前庫存數量無法讀取」。

同一段可購買狀態只發一次補貨通知，確認售完後會重新等待。

庫存數量取自「加入購物車」旁「＋」按鈕的 `data-salesstockqty`。首次讀到數量時建立基準。例如從 78 件開始，降到 68、58 件各發一次 LINE。若一次從 78 降到 55，會發兩則，並附上實際讀到的 55 件。庫存回升時以新數量重新起算。讀不到有效數值時保留先前的追蹤狀態。

請保持電腦與程式運作，一次執行一個實例。按 Ctrl+C 停止。保留 `starlux-flight-stock-state.json` 即可在重啟時延續通知狀態。
