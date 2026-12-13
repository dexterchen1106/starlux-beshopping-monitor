import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const productUrl = 'https://beshopping.jx-starlux.com/Product/Detail?id=DFB600109&siteMapId=SH01004'
const stateFile = new URL('./starlux-flight-stock-state.json', import.meta.url)
const sessionFile = fileURLToPath(new URL('./starlux-session.local.json', import.meta.url))
const productName = '星宇 AIRSORAYAMA A350-1000 1:200 銀色模型 B-58553'
const addLabel = /^(Add to Cart|加入購物車|加入購物袋)$/i
const soldLabel = /^(Sold Out|Out of Stock|售完|已售完|已售完畢|售罄|已售罄|缺貨|暫時缺貨|補貨中|已售罄，補貨中)[.!！。]?$/i
const stockDropStep = 10
const loginLabel = /^(Log in|Sign in|登入|會員登入)$/i

function classify({ product, sessionActive, sold, enabled, controls }) {
  if (!product || !sessionActive) return 'unknown'
  if (sold) return 'unavailable'
  if (controls === 1 && enabled) return 'available'
  return 'unknown'
}

async function inspectProduct(page) {
  const url = new URL(page.url())
  if (url.origin !== new URL(productUrl).origin || url.pathname.toLowerCase() !== '/product/detail' ||
      url.searchParams.get('id') !== 'DFB600109') throw new Error('目前頁面不是銀色模型 DFB600109 的商品詳情頁。')

  const headerLogin = page.locator('header').getByText(loginLabel).filter({ visible: true })
  const sessionActive = await headerLogin.count() === 0
  if (!sessionActive) throw new Error('頁首顯示登入入口，請確認登入狀態。')

  const title = page.locator('h1')
    .filter({ hasText: /^(?=.*A350-1000)(?=.*B-58553).*(?:銀|Silver)/is })
  await title.first().waitFor({ state: 'attached', timeout: 10000 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error
    throw new Error('商品頁找不到含 A350-1000、B-58553 和銀色的商品標題。')
  })
  const cart = page.locator('a, button, [role="button"]').filter({ hasText: addLabel })
    .or(page.locator('input[value="加入購物車"], input[value="Add to Cart"]')).filter({ visible: true })
  const titleSpans = await title.first().locator(':scope > span').allTextContents()
  const name = chineseProductName(titleSpans)
  const section = title.first().locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' con ')][1]")
  const buttons = await section.locator(cart).all()
  const enabled = buttons.length === 1 && await buttons[0].isEnabled() &&
    await buttons[0].evaluate(el => !el.closest('.disabled, [disabled], [aria-disabled="true"]') &&
      getComputedStyle(el).pointerEvents !== 'none')
  const sold = await section.getByText(soldLabel).filter({ visible: true }).count()
  const quantities = await section.locator('.form-stepper a.btn-plus[data-salesstockqty]').evaluateAll(
    elements => elements.map(element => element.getAttribute('data-salesstockqty')))
  const quantity = quantities.length === 1 ? parseStockQuantity(quantities[0]) : null
  const status = classify({ product: true, sessionActive, sold: sold > 0 || quantity === 0,
    enabled, controls: buttons.length })
  if (status === 'unknown') {
    throw new Error(`商品區偵測到 ${buttons.length} 個購物車按鈕和 ${sold} 個售完標記，無法判定庫存。`)
  }
  return { name, status, quantity: status === 'unavailable' ? 0 : quantity }
}

function parseStockQuantity(value) {
  if (!/^\d+$/.test(value ?? '')) return null
  const quantity = Number(value)
  return Number.isSafeInteger(quantity) ? quantity : null
}

function chineseProductName(titleSpans) {
  const chineseTitle = titleSpans[1]?.trim()
  return chineseTitle && /\p{Script=Han}/u.test(chineseTitle)
    ? chineseTitle
    : 'A350-1000 1:200 飛機模型B-58553（銀）'
}

function startupStockMessage(name, quantity) {
  if (quantity === 0) return name + ' 目前已售完'
  if (quantity === null) return name + ' 目前庫存數量無法讀取'
  return name + ' 目前庫存為 ' + quantity + ' 件'
}

function stockThresholds(baseline, quantity) {
  const thresholds = []
  for (let threshold = baseline - stockDropStep; threshold >= quantity; threshold -= stockDropStep) {
    thresholds.push(threshold)
  }
  return thresholds
}

async function check(page) {
  const response = await page.goto(productUrl, { waitUntil: 'load', timeout: 30000 })
  if (!response?.ok()) throw new Error('商品頁 HTTP ' + (response?.status() ?? 'unknown'))
  return inspectProduct(page)
}

function credentials() {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim()
  const to = process.env.LINE_USER_ID?.trim()
  if (!token || !/^U[0-9a-f]{32}$/i.test(to ?? '')) {
    throw new Error('請在 .env 設定 LINE_CHANNEL_ACCESS_TOKEN 和 LINE_USER_ID')
  }
  return { token, to }
}

async function push(message, retryKey) {
  const { token, to } = credentials()
  const response = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Line-Retry-Key': retryKey,
    },
    body: JSON.stringify({ to, messages: [{ type: 'text', text: message }] }),
    signal: AbortSignal.timeout(15000),
  })
  const acceptedRetry = response.status === 409 && response.headers.has('x-line-accepted-request-id')
  await response.body?.cancel()
  if (!response.ok && !acceptedRetry) throw new Error('LINE 推播失敗，HTTP ' + response.status)
}

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { notified: false }
  }
}

async function saveState(state) {
  const temporary = new URL(stateFile.href + '.tmp')
  await writeFile(temporary, JSON.stringify(state) + '\n', { mode: 0o600 })
  await rename(temporary, stateFile)
}

async function updateNotification(status, sessionId) {
  if (status === 'unknown') return
  const saved = await loadState()
  const state = saved.sessionId === sessionId ? saved : { sessionId, notified: false }
  if (status === 'unavailable') {
    if (state.notified || state.retryKey) {
      state.notified = false
      delete state.retryKey
      delete state.startedAt
      await saveState(state)
    }
    return
  }
  if (state.notified) return
  if (!state.retryKey || Date.now() - state.startedAt >= 23 * 60 * 60 * 1000) {
    state.retryKey = randomUUID()
    state.startedAt = Date.now()
    await saveState(state)
  }
  await push(['✈️ 星宇商品頁顯示可加入購物車', productName,
    '庫存可能隨時變動，請開啟商品頁確認。', productUrl].join('\n'), state.retryKey)
  state.notified = true
  delete state.retryKey
  delete state.startedAt
  await saveState(state)
  console.log('LINE 已接受推播')
}

async function updateStockNotification(quantity, sessionId) {
  const saved = await loadState()
  const state = saved.sessionId === sessionId ? saved : { sessionId, notified: false }
  const stock = state.stock ??= {}
  const sendPending = async () => {
    const { threshold, observedQuantity, retryKey } = stock.pending
    await push(['✈️ 星宇商品庫存下降 10 件', productName,
      '已達庫存門檻：' + threshold + ' 件', '本次查到庫存：' + observedQuantity + ' 件',
      productUrl].join('\n'), retryKey)
    stock.baseline = threshold
    delete stock.pending
    await saveState(state)
    console.log('LINE 已接受庫存下降通知，門檻：' + threshold + ' 件')
  }

  if (stock.pending) await sendPending()
  if (quantity === null || quantity === stock.lastQuantity) return

  if (stock.baseline === undefined || quantity > stock.lastQuantity) {
    stock.baseline = quantity
  }
  for (const threshold of stockThresholds(stock.baseline, quantity)) {
    stock.pending = { threshold, observedQuantity: quantity, retryKey: randomUUID() }
    await saveState(state)
    await sendPending()
  }
  stock.lastQuantity = quantity
  await saveState(state)
}

async function main() {
  const mode = process.argv[2]
  if (mode === '--self-test') {
    const available = { product: true, sessionActive: true, sold: false, enabled: true, controls: 1 }
    assert.equal(classify(available), 'available')
    assert.equal(classify({ ...available, sessionActive: false }), 'unknown')
    assert.equal(classify({ ...available, sold: true }), 'unavailable')
    assert.equal(classify({ ...available, enabled: false }), 'unknown')
    assert.equal(classify({ ...available, product: false }), 'unknown')
    assert.equal(classify({ ...available, controls: 2 }), 'unknown')
    assert.match('售完', soldLabel)
    assert.equal(chineseProductName(['English', ' 中文商品 ']), '中文商品')
    assert.equal(chineseProductName(['English']), 'A350-1000 1:200 飛機模型B-58553（銀）')
    assert.equal(startupStockMessage('商品', 77), '商品 目前庫存為 77 件')
    assert.equal(startupStockMessage('商品', 0), '商品 目前已售完')
    assert.equal(startupStockMessage('商品', null), '商品 目前庫存數量無法讀取')
    assert.equal(parseStockQuantity('78'), 78)
    assert.equal(parseStockQuantity('0'), 0)
    for (const invalid of [null, '', '-1', '1.5', '9007199254740992']) {
      assert.equal(parseStockQuantity(invalid), null)
    }
    assert.deepEqual(stockThresholds(78, 69), [])
    assert.deepEqual(stockThresholds(78, 68), [68])
    assert.deepEqual(stockThresholds(78, 55), [68, 58])
    assert.deepEqual(stockThresholds(10, 0), [0])
    console.log('庫存判斷與下降門檻測試通過')
    return
  }
  if (mode === '--test-line') {
    await push('✅ 星宇補貨監控測試通知\n' + productUrl, randomUUID())
    console.log('LINE 已接受測試推播，請查看手機。')
    return
  }
  const setup = mode === '--setup'
  const checkOnly = mode === '--check'
  if (mode && !setup && !checkOnly) throw new Error('支援 --setup、--check、--test-line、--self-test')
  if (!setup && !checkOnly) credentials()
  const seconds = Number(process.env.CHECK_INTERVAL_SECONDS ?? '600')
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400) {
    throw new Error('CHECK_INTERVAL_SECONDS 必須是 60 到 86400 的整數')
  }

  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: !setup })
  try {
    if (setup) {
      const page = await browser.newPage({ locale: 'zh-TW' })
      await page.goto(productUrl, { timeout: 30000 })
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      let status
      try {
        while (!status) {
          const answer = await terminal.question('請登入、選好航段並開啟銀色模型商品頁，按 Enter 檢查，或輸入 q 結束。')
          if (answer.trim().toLowerCase() === 'q' || !browser.isConnected()) return
          try {
            ({ status } = await inspectProduct(page))
          } catch (error) {
            console.error(error.message)
          }
        }
      } finally {
        terminal.close()
      }
      const session = await page.context().storageState({ indexedDB: true })
      await writeFile(sessionFile + '.tmp', JSON.stringify({ sessionId: randomUUID(), storageState: session }), { mode: 0o600 })
      await rename(sessionFile + '.tmp', sessionFile)
      console.log('已儲存本機登入狀態。商品狀態：' + (status === 'unavailable' ? '售完' : '可加入購物車'))
      return
    }

    const session = await readFile(sessionFile, 'utf8').catch(error => {
      if (error.code === 'ENOENT') throw new Error('請先執行 --setup 手動登入並選擇航班')
      throw error
    })
    const { sessionId, storageState } = JSON.parse(session)
    if (!sessionId || !storageState) throw new Error('請重新執行 --setup 更新本機登入狀態')
    const page = await browser.newPage({ locale: 'zh-TW', storageState })
    const startupRetryKey = randomUUID()
    let startupMessage
    let startupNotified = false
    for (;;) {
      try {
        const { name, status, quantity } = await check(page)
        const time = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })
        console.log(time, name, { available: '可加入購物車', unavailable: '售完',
          unknown: '無法判定商品狀態。若登入已過期，請重新執行 --setup' }[status], quantity === null ? '庫存數量無法讀取' : '庫存：' + quantity + ' 件')
        if (checkOnly) {
          if (status === 'unknown') process.exitCode = 2
          break
        }
        if (!startupNotified) {
          startupMessage ??= startupStockMessage(name, quantity) + '\n' + productUrl
          try {
            await push(startupMessage, startupRetryKey)
            startupNotified = true
            console.log('LINE 已接受啟動庫存通知')
          } catch (error) {
            console.error(error.message)
          }
        }
        try {
          await updateNotification(status, sessionId)
        } finally {
          await updateStockNotification(quantity, sessionId)
        }
      } catch (error) {
        if (checkOnly || !browser.isConnected()) throw error
        console.error(error.message)
      }
      await sleep(seconds * 1000)
    }
  } finally {
    await browser.close()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
