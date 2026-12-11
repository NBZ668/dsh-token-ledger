/**
 * Client half:
 *  - `shell.overlay`: a 240px floating ledger card, default top-right,
 *    draggable, collapses to a bare "expand" strip (no numbers), position
 *    remembered per viewport and clamped to the current window.
 *  - `sidebar.panellist` + `main`: the full page, always reachable — the
 *    fallback if the float is ever lost. The page shows every provider as a
 *    switchable tab so a second ledger is never hidden.
 *
 * Polling is five seconds, pauses while the document is hidden, and the strip
 * keeps no numbers, so a paused snapshot can never look live.
 */

// 这个 id 必须与 package.json 的 name 完全一致：DSH 前端按包名匹配客户端模块，
// 对不上就整块不加载（Host 侧照常 apply，但图标和面板全没有）。
// 改包名时和三处一起改：package.json、这里、cordis.patch.yml。
// test/name-consistency.test.mjs 会检查。
window.__ModuleLoader__.load({
  id: '@nbzr66/dsh-token-ledger',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    const NS = 'tokenLedger'
    const PANEL_ID = 'token-ledger'
    const FLOAT_ID = 'token-ledger.float'
    const SNAPSHOT_PATH = '/api/token-ledger/snapshot'
    const BALANCE_PATH = '/api/token-ledger/balance'
    const PRICE_PATH = '/api/token-ledger/price'
    const FETCH_PRICE_PATH = '/api/token-ledger/fetch-price'
    const POLL_MS = 5000
    const COLLAPSE_KEY = 'token-ledger:collapsed'
    const POS_KEY = 'token-ledger:pos'
    const FLOAT_W = 240
    const STRIP_W = 132
    const STRIP_H = 34
    const EDGE = 8

    // 桌面版兜底：Host 在 index 里注入的页面初值
    const BOOT = (() => {
      try { return window.__TOKEN_LEDGER_BOOT__ || null } catch (e) { return null }
    })()

    /**
     * 必须用相对路径。
     * 桌面版页面来源是 `dsh-app://app`，拼成 `http://127.0.0.1:<port>/...` 就是跨源，
     * Chromium 直接按 CORS 拦掉（Access-Control-Allow-Origin 不存在，拦得毫无余地）。
     * 相对路径在桌面走 `dsh-app://app/api/...`，由 Electron 主进程的 forwardWebRequest
     * 转发到 Host 并补上认证 cookie；Web 版相对路径本来就是同源。
     */
    function requestSnapshot(force = false) {
      const url = force ? SNAPSHOT_PATH + '?force=1' : SNAPSHOT_PATH
      return window.fetch(url, { cache: 'no-store', credentials: 'include' })
    }

    const zh = {
      panel: 'Token 账本',
      collapse: '收起',
      expand: '展开',
      balance: '余额',
      balanceHint: '点一下改余额',
      liveHint: (name, v) => `${name} 实查 ${v}`,
      refreshLive: '重新查一次余额',
      daysLeft: (d) => `按今天这个花法 还能用 ${d} 天`,
      todaySpend: '今日花费',
      todayShort: '今日',
      busy: '忙时',
      idle: '闲时',
      calls: '调用',
      times: '次',
      hitRate: '缓存命中率',
      unitPrice: '当前单价 每百万 token',
      input: '输入',
      output: '输出',
      cache: '缓存',
      halve: (hhmm) => `${hhmm} 后切闲时 全部减半`,
      double: (hhmm) => `${hhmm} 后切忙时 全部翻倍`,
      switchAt: (hhmm) => `${hhmm} 后切换时段`,
      unset: '未设置',
      confirm: '确定',
      cancel: '取消',
      addModel: '+ 添加模型',
      pickModel: '选一个模型',
      modelManualHint: '这个线路在 DSH 配置里没有模型列表，只能手输',
      priceFrom: (day) => `价格来自官网（${day} 抓的），可以手改`,
      priceLookupFailed: '没查到官网价，自己填吧',
      priceLooking: '正在问官网…',
      providerLabel: '线路',
      modelLabel: '模型名',
      priceInput: '输入价',
      priceOutput: '输出价',
      priceCache: '缓存价',
      save: '保存',
      priceHint: '元 / 百万 token；忙闲同价',
      noData: '还没有账本数据，先跑一次补算。',
      loading: '加载中…',
      failed: '连接失败，显示上次数据',
      stale: '打开时的快照，点刷新重取',
      refresh: '刷新',
    }
    const en = {
      panel: 'Token ledger',
      collapse: 'Collapse',
      expand: 'Expand',
      balance: 'Balance',
      balanceHint: 'Click to change the balance',
      liveHint: (name, v) => `${name} live ${v}`,
      refreshLive: 'Query the balance again',
      daysLeft: (d) => `About ${d} days left at today's pace`,
      todaySpend: "Today's spend",
      todayShort: 'Today',
      busy: 'Busy',
      idle: 'Idle',
      calls: 'calls',
      times: '',
      hitRate: 'Cache hit rate',
      unitPrice: 'Current price per million tokens',
      input: 'Input',
      output: 'Output',
      cache: 'Cache',
      halve: (hhmm) => `Off-peak (half price) after ${hhmm}`,
      double: (hhmm) => `Peak price after ${hhmm}`,
      switchAt: (hhmm) => `Window changes after ${hhmm}`,
      unset: 'Not set',
      confirm: 'OK',
      cancel: 'Cancel',
      addModel: '+ Add model',
      pickModel: 'Choose a model',
      modelManualHint: 'No model list in the DSH config for this provider — type it manually',
      priceFrom: (day) => `Price from the official site (fetched ${day}) — editable`,
      priceLookupFailed: 'No official price found — fill it in',
      priceLooking: 'Asking the official site…',
      providerLabel: 'Provider',
      modelLabel: 'Model',
      priceInput: 'Input',
      priceOutput: 'Output',
      priceCache: 'Cache',
      save: 'Save',
      priceHint: 'CNY per million tokens; same price busy and idle',
      noData: 'No ledger data yet. Run a backfill first.',
      loading: 'Loading…',
      failed: 'Disconnected, showing the last snapshot',
      stale: 'Snapshot from page load; refresh to re-fetch',
      refresh: 'Refresh',
    }

    /* ── 样式 ─────────────────────────────────────────────── */

    const cardStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '16px',
      borderRadius: '12px',
      background: 'var(--dsw-alias-card-fill)',
      border: '1px solid var(--dsw-alias-border-selected)',
      minWidth: 0,
    }

    const labelStyle = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }
    const mutedStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }

    const bigNumberStyle = {
      fontSize: '40px',
      lineHeight: 1.15,
      fontWeight: 600,
      letterSpacing: '-0.5px',
      fontVariantNumeric: 'tabular-nums',
      color: 'var(--dsw-alias-label-primary)',
    }

    const bigNumberButtonStyle = {
      ...bigNumberStyle,
      border: 'none',
      padding: '0',
      background: 'transparent',
      cursor: 'pointer',
      textAlign: 'left',
      font: 'inherit',
      fontSize: '40px',
      lineHeight: 1.15,
      fontWeight: 600,
    }

    const midNumberStyle = {
      fontSize: '28px',
      lineHeight: 1.2,
      fontWeight: 600,
      fontVariantNumeric: 'tabular-nums',
      color: 'var(--dsw-alias-label-primary)',
    }

    const blueNumberStyle = { ...midNumberStyle, fontSize: '24px', color: 'var(--dsw-alias-link)' }

    const linkButtonStyle = {
      border: 'none',
      background: 'transparent',
      color: 'var(--dsw-alias-link)',
      cursor: 'pointer',
      padding: '0',
      fontSize: '14px',
      fontWeight: 600,
      textAlign: 'left',
    }

    const inputStyle = {
      width: '100%',
      fontSize: '18px',
      fontWeight: 600,
      padding: '4px 8px',
      color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-interactive-bg-hover-solid)',
      border: '1px solid var(--dsw-alias-border-selected)',
      borderRadius: '8px',
      outline: 'none',
      fontVariantNumeric: 'tabular-nums',
      boxSizing: 'border-box',
    }

    const titleStyle = { fontSize: '16px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }

    const badgeStyle = {
      padding: '3px 10px',
      borderRadius: '999px',
      fontSize: '11px',
      fontWeight: 600,
      background: 'var(--dsw-alias-state-warn-primary)',
      color: 'var(--dsw-alias-label-on-color)',
      whiteSpace: 'nowrap',
    }

    const badgeIdleStyle = {
      ...badgeStyle,
      background: 'var(--dsw-alias-state-success-tertiary)',
      color: 'var(--dsw-alias-state-success-primary)',
    }

    const rowStyle = { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }

    /* ── 格式化 ───────────────────────────────────────────── */

    function fmtMoney(v) {
      return v == null ? '—' : '¥' + Number(v).toFixed(2)
    }

    function fmtPct(v) {
      return v == null ? '—' : (Number(v) * 100).toFixed(2) + '%'
    }

    function fmtTokens(n) {
      if (!n) return '0'
      if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿'
      if (n >= 1e4) return Math.round(n / 1e4).toLocaleString('en-US') + ' 万'
      return String(n)
    }

    function shortHour(hhmm) {
      if (!hhmm) return ''
      const [hh, mm] = String(hhmm).split(':').map(Number)
      return mm ? `${hh}:${String(mm).padStart(2, '0')}` : String(hh)
    }

    function clockOf(isoText) {
      return isoText ? isoText.slice(11, 16) : ''
    }

    /* ── 轮询 ─────────────────────────────────────────────── */

    function useSnapshot(enabled = true) {
      const [snap, setSnap] = useState(() => BOOT)
      const [failed, setFailed] = useState(false)
      const [reloadKey, setReloadKey] = useState(0)
      const reload = useCallback(() => setReloadKey((k) => k + 1), [])

      useEffect(() => {
        if (!enabled) return undefined
        let alive = true
        let timer = null
        let failures = 0

        const read = async () => {
          try {
            const res = await requestSnapshot()
            if (!res.ok) throw new Error('status ' + res.status)
            const data = await res.json()
            if (alive) { setSnap(data); setFailed(false); failures = 0 }
          } catch (e) {
            if (alive) { setFailed(true); failures += 1 }
          }
        }

        // 桌面版认证不通时别每 5 秒敲门：连续失败三次后退到 30 秒
        const loop = async () => {
          await read()
          if (!alive) return
          timer = window.setTimeout(loop, failures >= 3 ? 30000 : POLL_MS)
        }

        const start = () => {
          if (timer !== null) return
          void loop()
        }
        const stop = () => {
          if (timer === null) return
          window.clearTimeout(timer)
          timer = null
        }
        const onVisibility = () => { if (document.hidden) stop(); else start() }

        if (!document.hidden) start()
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          alive = false
          stop()
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [reloadKey])

      /** 强制重查余额：跳过服务端 5 分钟缓存，用于面板上那个手动刷新的圈圈 */
      const refreshLive = useCallback(async () => {
        try {
          const res = await requestSnapshot(true)
          if (!res.ok) return false
          const data = await res.json()
          setSnap(data)
          setFailed(false)
          return true
        } catch (e) {
          return false
        }
      }, [])

      return { snap, failed, reload, refreshLive }
    }

    function pickPrimary(providers) {
      return providers
        .slice()
        .sort((a, b) => {
          const ab = a.balanceYuan != null ? 1 : 0
          const bb = b.balanceYuan != null ? 1 : 0
          if (ab !== bb) return bb - ab
          return (b.todayCalls || 0) - (a.todayCalls || 0)
        })[0] || null
    }

    /* ── 卡片 ─────────────────────────────────────────────── */

    function BalanceBlock({ p, t, onSaved, compact, refreshLive }) {
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState('')
      const [saving, setSaving] = useState(false)
      const [refreshing, setRefreshing] = useState(false)

      const open = () => {
        setDraft(p.balanceYuan != null ? String(p.balanceYuan) : '')
        setEditing(true)
      }

      const live = p.live
      const liveOk = !!(live && live.ok)
      const liveBad = !!(live && !live.ok)

      if (!editing) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('button', {
            type: 'button',
            style: compact ? { ...bigNumberButtonStyle, fontSize: '32px' } : bigNumberButtonStyle,
            title: t('balanceHint'),
            onClick: open,
          }, p.balanceYuan != null ? fmtMoney(p.balanceYuan) : t('unset')),
          liveOk
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } },
                  t('liveHint')(live.vendorLabel || '账户', live.currency === 'USD' ? '$' + Number(live.totalBalance).toFixed(2) : fmtMoney(live.totalBalance))),
                refreshLive
                  ? h('button', {
                      type: 'button',
                      title: t('refreshLive'),
                      style: {
                        width: '16px',
                        height: '16px',
                        padding: 0,
                        borderRadius: '50%',
                        border: '1px solid var(--dsw-alias-label-tertiary)',
                        background: 'transparent',
                        color: 'var(--dsw-alias-label-tertiary)',
                        fontSize: '11px',
                        lineHeight: '13px',
                        cursor: 'pointer',
                        opacity: refreshing ? 0.4 : 1,
                      },
                      disabled: refreshing,
                      onClick: async () => {
                        if (refreshing || !refreshLive) return
                        setRefreshing(true)
                        try {
                          await refreshLive()
                        } finally {
                          setRefreshing(false)
                        }
                      },
                    }, '↻')
                  : null,
              )
            : null,
          liveBad
            ? h('div', {
                style: { fontSize: '12px', lineHeight: 1.4, color: 'var(--dsw-alias-state-error-primary, #d33)' },
                title: live.detail || '',
              }, (live.error || '查不到余额') + (live.hint ? ' · ' + live.hint : ''))
            : null,
          p.daysLeft != null
            ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' } },
                t('daysLeft')(Math.round(p.daysLeft)))
            : null,
        )
      }

      const submit = async () => {
        const yuan = Number(draft)
        if (!Number.isFinite(yuan) || yuan < 0 || saving) return
        setSaving(true)
        try {
          const res = await fetch(BALANCE_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: p.provider, yuan }),
          })
          if (!res.ok) throw new Error('status ' + res.status)
          setEditing(false)
          setDraft('')
          onSaved()
        } finally {
          setSaving(false)
        }
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('input', {
          type: 'number',
          inputMode: 'decimal',
          min: '0',
          step: '0.01',
          style: inputStyle,
          value: draft,
          autoFocus: true,
          disabled: saving,
          placeholder: '0.00',
          onChange: (e) => setDraft(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter') submit()
            if (e.key === 'Escape') { setEditing(false); setDraft('') }
          },
        }),
        h('div', { style: { display: 'flex', gap: '10px' } },
          h('button', {
            type: 'button',
            style: { ...linkButtonStyle, color: 'var(--dsw-alias-state-success-primary)' },
            onClick: submit,
            disabled: saving,
          }, saving ? '…' : t('confirm')),
          h('button', {
            type: 'button',
            style: { ...linkButtonStyle, color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 },
            onClick: () => { setEditing(false); setDraft('') },
          }, t('cancel')),
        ),
      )
    }

    const smallInputStyle = {
      ...inputStyle,
      fontSize: '13px',
      fontWeight: 400,
      padding: '3px 6px',
    }

    const fieldRowStyle = { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }

    /** 添加模型：校验全在 Host 侧，这里只负责把原话显示出来 */
    function AddModelForm({ providers, currentProvider, t, onSaved, modelCatalog }) {
      const [open, setOpen] = useState(false)
      const [provider, setProvider] = useState(currentProvider || (providers[0] ? providers[0].provider : ''))
      const [model, setModel] = useState('')
      const [input, setInput] = useState('')
      const [output, setOutput] = useState('')
      const [cache, setCache] = useState('')
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      const [lookup, setLookup] = useState(false)
      const [priceNote, setPriceNote] = useState('')

      const models = (modelCatalog && modelCatalog[provider]) || []

      if (!open) {
        return h('button', {
          type: 'button',
          style: { ...linkButtonStyle, fontSize: '12px', color: 'var(--dsw-alias-link)' },
          onClick: () => { setError(''); setOpen(true) },
        }, t('addModel'))
      }

      /** 选了模型就去官网问一次价，问到就填上，问不到只提示不挡路 */
      const lookupPrice = async (prov, modelId) => {
        if (!prov || !modelId) return
        setLookup(true)
        setPriceNote('')
        try {
          const res = await fetch(FETCH_PRICE_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: prov, model: modelId }),
          })
          const data = await res.json().catch(() => ({}))
          if (res.ok && data.ok) {
            setInput(String(data.busy.input))
            setOutput(String(data.busy.output))
            setCache(String(data.busy.cache))
            setPriceNote(t('priceFrom')((data.fetchedAt || '').slice(0, 10)))
          } else {
            setPriceNote(data.error || t('priceLookupFailed'))
          }
        } catch (e) {
          setPriceNote(t('priceLookupFailed'))
        } finally {
          setLookup(false)
        }
      }

      const submit = async () => {
        if (saving) return
        if (!model) { setError(t('pickModel')); return }
        setSaving(true)
        setError('')
        try {
          const res = await fetch(PRICE_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider,
              model,
              input: Number(input),
              output: Number(output),
              cache: Number(cache),
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) { setError(data.error || 'HTTP ' + res.status); return }
          setOpen(false)
          setModel(''); setInput(''); setOutput(''); setCache('')
          onSaved()
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setSaving(false)
        }
      }

      const field = (label, value, setValue, placeholder) => h('label', { style: fieldRowStyle },
        h('span', { style: { ...labelStyle, fontSize: '11px' } }, label),
        h('input', {
          type: 'number',
          inputMode: 'decimal',
          min: '0',
          step: '0.01',
          style: smallInputStyle,
          value,
          disabled: saving,
          placeholder,
          onChange: (e) => setValue(e.target.value),
        }),
      )

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
        h('label', { style: fieldRowStyle },
          h('span', { style: { ...labelStyle, fontSize: '11px' } }, t('providerLabel')),
          h('select', {
            style: { ...smallInputStyle, padding: '3px 4px' },
            value: provider,
            disabled: saving,
            onChange: (e) => { setProvider(e.target.value); setModel('') },
          }, providers.map((p) => h('option', { key: p.provider, value: p.provider }, p.provider))),
        ),
        h('label', { style: fieldRowStyle },
          h('span', { style: { ...labelStyle, fontSize: '11px' } }, t('modelLabel')),
          models.length
            ? h('select', {
                style: { ...smallInputStyle, padding: '3px 4px' },
                value: model,
                disabled: saving || lookup,
                onChange: (e) => { setModel(e.target.value); lookupPrice(provider, e.target.value) },
              },
                h('option', { value: '' }, t('pickModel')),
                models.map((id) => h('option', { key: id, value: id }, id)),
              )
            : h('input', {
                type: 'text',
                style: smallInputStyle,
                value: model,
                disabled: saving,
                placeholder: 'qwen3.8-max',
                onChange: (e) => setModel(e.target.value),
              }),
          models.length
            ? null
            : h('span', { style: { ...labelStyle, fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' } },
                t('modelManualHint')),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '4px' } },
          field(t('priceInput'), input, setInput, '2'),
          field(t('priceOutput'), output, setOutput, '8'),
          field(t('priceCache'), cache, setCache, '0.04'),
        ),
        lookup
          ? h('div', { style: { ...mutedStyle, fontSize: '10px' } }, t('priceLooking'))
          : (priceNote
            ? h('div', { style: { ...mutedStyle, fontSize: '10px', color: 'var(--dsw-alias-link)' } }, priceNote)
            : null),
        h('div', { style: { ...mutedStyle, fontSize: '10px' } }, t('priceHint')),
        error
          ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-state-error-primary, #e5484d)' } }, error)
          : null,
        h('div', { style: { display: 'flex', gap: '10px' } },
          h('button', {
            type: 'button',
            style: { ...linkButtonStyle, fontSize: '13px', color: 'var(--dsw-alias-state-success-primary)' },
            onClick: submit,
            disabled: saving,
          }, saving ? '…' : t('save')),
          h('button', {
            type: 'button',
            style: { ...linkButtonStyle, fontSize: '13px', color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 },
            onClick: () => { setOpen(false); setError('') },
          }, t('cancel')),
        ),
      )
    }

    function LedgerCards({ p, t, onSaved, compact, providers, modelCatalog, refreshLive }) {
      const win = p.window
      const badgeText = p.peak === 'busy' && win
        ? `${t('busy')} · ${shortHour(win.from)}-${shortHour(win.to)}`
        : (p.peak === 'busy' ? t('busy') : t('idle'))

      const price = p.price || { input: '—', output: '—', cache: '—' }
      let tail = null
      if (p.nextPeak) {
        const hhmm = clockOf(p.nextPeak.at)
        if (p.peak === 'busy' && p.nextPeak.peak === 'idle') tail = t('halve')(hhmm)
        else if (p.peak !== 'busy' && p.nextPeak.peak === 'busy') tail = t('double')(hhmm)
        else tail = t('switchAt')(hhmm)
      }

      const cell = (label, value) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
        h('span', { style: labelStyle }, label),
        h('span', { style: { fontSize: '15px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, '¥' + value),
      )

      return [
        h('div', { key: 'balance', style: cardStyle },
          h('div', { style: labelStyle }, t('balance')),
          h(BalanceBlock, { p, t, onSaved, compact, refreshLive }),
        ),
        h('div', { key: 'today', style: cardStyle },
          h('div', { style: rowStyle },
            h('div', { style: labelStyle }, t('todaySpend')),
            h('div', { style: { marginLeft: 'auto' } },
              h('span', { style: p.peak === 'busy' ? badgeStyle : badgeIdleStyle }, badgeText)),
          ),
          h('div', { style: compact ? { ...midNumberStyle, fontSize: '24px' } : midNumberStyle }, fmtMoney(p.todayYuan)),
          h('div', { style: mutedStyle },
            `${t('calls')} ${p.todayCalls} ${t('times')} · ${fmtTokens(p.todayTokens)} token`),
        ),
        h('div', { key: 'hit', style: cardStyle },
          h('div', { style: labelStyle }, t('hitRate')),
          h('div', { style: compact ? { ...blueNumberStyle, fontSize: '20px' } : blueNumberStyle }, fmtPct(p.hitRate)),
          h('div', {
            style: {
              height: '6px',
              borderRadius: '3px',
              background: 'var(--dsw-alias-interactive-bg-hover)',
              overflow: 'hidden',
            },
          }, h('div', {
            style: {
              width: Math.max(2, (p.hitRate || 0) * 100) + '%',
              height: '100%',
              borderRadius: '3px',
              background: 'var(--dsw-alias-link)',
            },
          })),
        ),
        h('div', { key: 'price', style: cardStyle },
          h('div', { style: labelStyle }, t('unitPrice')),
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '6px' } },
            cell(t('input'), price.input),
            cell(t('output'), price.output),
            cell(t('cache'), price.cache),
          ),
          tail ? h('div', { style: mutedStyle }, tail) : null,
          h(AddModelForm, { providers, currentProvider: p.provider, t, onSaved, modelCatalog }),
        ),
      ]
    }

    /* ── 线路切换 ─────────────────────────────────────────── */

    function ProviderTabs({ providers, currentId, onSelect, compact, t }) {
      if (providers.length <= 1) return null
      return h('div', {
        style: {
          display: 'flex',
          gap: '6px',
          overflowX: 'auto',
          paddingBottom: '2px',
        },
      },
      providers.map((p) => h('button', {
        key: p.provider,
        type: 'button',
        onClick: () => onSelect(p.provider),
        style: {
          flex: compact ? '1 1 0' : '0 0 auto',
          minWidth: 0,
          textAlign: 'left',
          padding: compact ? '5px 6px' : '8px 12px',
          borderRadius: '8px',
          border: '1px solid ' + (p.provider === currentId ? 'var(--dsw-alias-border-selected)' : 'transparent'),
          background: p.provider === currentId ? 'var(--dsw-alias-card-fill)' : 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          cursor: 'pointer',
          fontSize: compact ? '10px' : '12px',
        },
      },
        h('div', {
          style: { fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
        }, p.provider),
        h('div', {
          style: {
            color: 'var(--dsw-alias-label-tertiary)',
            fontSize: compact ? '10px' : '11px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          },
        }, `${fmtMoney(p.balanceYuan)} · ${t('todayShort')} ${fmtMoney(p.todayYuan)}`),
      )))
    }

    /* ── 固定页（侧边栏入口，兜底） ───────────────────────── */

    function LedgerPanel({ t }) {
      const { snap, failed, reload, refreshLive } = useSnapshot()
      const providers = snap && Array.isArray(snap.providers) ? snap.providers : []
      const [selected, setSelected] = useState(null)
      const primary = pickPrimary(providers)
      const current = providers.find((p) => p.provider === selected) || primary

      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
          padding: '24px',
          height: '100%',
          overflow: 'auto',
          background: 'var(--dsw-alias-illustration-background)',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: '13px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', null,
          h('div', { style: titleStyle }, t('panel')),
          h('div', { style: { ...mutedStyle, marginTop: '2px' } }, current ? current.provider : ''),
        ),
        h(ProviderTabs, { providers, currentId: current ? current.provider : null, onSelect: setSelected, t }),
      ),
      current
        ? h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: '14px',
              alignContent: 'start',
            },
          }, LedgerCards({ p: current, t, onSaved: reload, providers, modelCatalog: snap && snap.modelCatalog, refreshLive }))
        : h('div', { style: mutedStyle }, snap ? t('noData') : t('loading')),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('span', { style: mutedStyle },
          (snap ? '更新于 ' + snap.generatedAt : t('loading'))
          + ' · 5 秒刷新'
          + (failed ? ' · ' + (BOOT ? t('stale') : t('failed')) : '')),
        h('button', {
          type: 'button',
          style: { ...linkButtonStyle, fontSize: '12px' },
          onClick: reload,
        }, t('refresh')),
      ),
      )
    }

    /* ── 浮层 ─────────────────────────────────────────────── */

    function loadPos() {
      try {
        const j = JSON.parse(window.localStorage.getItem(POS_KEY) || 'null')
        if (j && Number.isFinite(j.x) && Number.isFinite(j.y)) return j
      } catch (e) { /* 忽略 */ }
      return null
    }

    function clampPos(p, w, h) {
      return {
        x: Math.max(EDGE, Math.min(p.x, window.innerWidth - w - EDGE)),
        y: Math.max(EDGE, Math.min(p.y, window.innerHeight - h - EDGE)),
      }
    }

    function FloatingLedger({ t }) {
      const { snap, failed, reload, refreshLive } = useSnapshot()
      const [collapsed, setCollapsed] = useState(() => {
        try { return window.localStorage.getItem(COLLAPSE_KEY) === '1' } catch (e) { return false }
      })
      const [selected, setSelected] = useState(null)
      const [pos, setPos] = useState(() => {
        const w = collapsed ? STRIP_W : FLOAT_W
        const saved = loadPos()
        const base = saved || { x: window.innerWidth - w - 20, y: 88 }
        return clampPos(base, w, collapsed ? STRIP_H : 560)
      })
      const [dragging, setDragging] = useState(false)
      const dragRef = useRef(null)
      const boxRef = useRef(null)

      const providers = snap && Array.isArray(snap.providers) ? snap.providers : []
      const primary = pickPrimary(providers)
      const current = providers.find((p) => p.provider === selected) || primary
      const width = collapsed ? STRIP_W : FLOAT_W

      useEffect(() => {
        const onResize = () => {
          const rect = boxRef.current ? boxRef.current.getBoundingClientRect() : { width, height: 560 }
          setPos((prev) => clampPos(prev, rect.width || width, rect.height || 560))
        }
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [width])

      const savePos = (next) => {
        try { window.localStorage.setItem(POS_KEY, JSON.stringify(next)) } catch (e) { /* 忽略 */ }
      }

      const onPointerDown = (e) => {
        if (e.button !== 0) return
        const el = boxRef.current
        if (!el) return
        const rect = el.getBoundingClientRect()
        dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top }
        setDragging(true)
        e.currentTarget.setPointerCapture(e.pointerId)
        e.preventDefault()
      }

      const onPointerMove = (e) => {
        const d = dragRef.current
        if (!d) return
        const rect = boxRef.current ? boxRef.current.getBoundingClientRect() : { width, height: 560 }
        setPos(clampPos({ x: e.clientX - d.dx, y: e.clientY - d.dy }, rect.width, rect.height))
      }

      const onPointerUp = () => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(false)
        setPos((prev) => { savePos(prev); return prev })
      }

      const toggleCollapsed = () => {
        setCollapsed((prev) => {
          const next = !prev
          try { window.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0') } catch (e) { /* 忽略 */ }
          const w = next ? STRIP_W : FLOAT_W
          setPos((p) => clampPos(p, w, next ? STRIP_H : 560))
          return next
        })
      }

      const titleBar = h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          cursor: dragging ? 'grabbing' : 'grab',
          userSelect: 'none',
          touchAction: 'none',
        },
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: onPointerUp,
      },
        h('div', { style: { fontSize: collapsed ? '12px' : '14px', fontWeight: 600, minWidth: 0 } }, t('panel')),
        h('button', {
          type: 'button',
          title: collapsed ? t('expand') : t('collapse'),
          style: {
            marginLeft: 'auto',
            border: 'none',
            background: 'transparent',
            color: 'var(--dsw-alias-label-tertiary)',
            cursor: 'pointer',
            fontSize: collapsed ? '12px' : '13px',
            padding: '2px 6px',
            whiteSpace: 'nowrap',
          },
          onPointerDown: (e) => e.stopPropagation(),
          onClick: toggleCollapsed,
        }, collapsed ? t('expand') : '—'),
      )

      const body = collapsed ? null : h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          marginTop: '10px',
          maxHeight: 'calc(100vh - 120px)',
          overflow: 'auto',
        },
      },
        h(ProviderTabs, {
          providers,
          currentId: current ? current.provider : null,
          onSelect: setSelected,
          compact: true,
          t,
        }),
        current
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              LedgerCards({ p: current, t, onSaved: reload, compact: true, providers, modelCatalog: snap && snap.modelCatalog, refreshLive }))
          : h('div', { style: mutedStyle }, snap ? t('noData') : t('loading')),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: mutedStyle },
            (snap ? '更新于 ' + snap.generatedAt : t('loading'))
            + ' · 5 秒刷新'
            + (failed ? ' · ' + (BOOT ? t('stale') : t('failed')) : '')),
          h('button', {
            type: 'button',
            style: { ...linkButtonStyle, fontSize: '11px' },
            onClick: reload,
          }, t('refresh')),
        ),
      )

      return h('div', {
        ref: boxRef,
        style: {
          position: 'fixed',
          left: pos.x + 'px',
          top: pos.y + 'px',
          width: width + 'px',
          boxSizing: 'border-box',
          padding: collapsed ? '8px 10px' : '12px',
          borderRadius: '12px',
          background: 'var(--dsw-alias-bg-base)',
          border: '1px solid var(--dsw-alias-border-selected)',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28)',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: '13px',
        },
      }, titleBar, body)
    }

    function LedgerIcon({ size, active }) {
      const s = size || 22
      const color = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      return h('svg', {
        width: s, height: s, viewBox: '0 0 24 24', 'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 3, fill: 'none', stroke: color, strokeWidth: 1.6 }),
      h('path', { d: 'M3 9.5h18', stroke: color, strokeWidth: 1.6 }),
      h('path', { d: 'M7 14h5', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round' }),
      h('circle', { cx: 16.5, cy: 14, r: 1.4, fill: color }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'token-ledger: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: FLOAT_ID,
          order: 50,
          locale: NS,
        }, () => h(FloatingLedger, { t })))

        const Page = () => h(LedgerPanel, { t })
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, Page))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          locale: NS,
          label: () => t('panel'),
        }, LedgerIcon))
      },
    }
  },
})