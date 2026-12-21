/**
 * dsh-cache-guard - prompt-cache anomaly detection + broad-cause classification.
 * Host side: monitors session events, exposes HTTP endpoints for the browser UI.
 */
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const name = 'cache-guard-xq'
const PLUGIN = 'dsh-cache-guard-xq'
const APPLY_KEY = '__dsh_cache_guard_xq_applied__'
const CONFIG_EVENT = 'cache-guard/config'
// 可移植路径：默认落在 DSH 家目录下，可用环境变量覆盖。
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DATA_ROOT = process.env.DSH_CACHE_GUARD_DIR || path.join(DSH_HOME, 'cache-guard')
const REPORT_DIR = path.join(DATA_ROOT, 'reports')
const STATE_FILE = path.join(DATA_ROOT, 'state.json')
const DIAG_FILE = path.join(DATA_ROOT, 'diag.log')

// 会话是否启用预警的开关状态，保存在插件自己的 JSON 文件里，
// 绝不能用 session.append(CONFIG_EVENT) 写进会话日志：DSH 的日志读取器
// 只接受已知事件类型或带 ignorable:true 的未知事件，append 无法设置
// ignorable，写进去会让整个会话无法重新加载。
function hash(s) {
  let x = 5381
  for (let i = 0; i < s.length; i++) x = ((x * 33) ^ s.charCodeAt(i)) >>> 0
  return x.toString(16).padStart(8, '0')
}
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {} } catch (e) { return {} }
}
function saveState(obj) {
  try { if (!fs.existsSync(DATA_ROOT)) fs.mkdirSync(DATA_ROOT, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(obj)) } catch (e) {}
}

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  highSensitivity: z.boolean().default(true).volatile(),
  skipNoCacheModels: z.boolean().default(true).volatile(),
  cancelOnAlert: z.boolean().default(true).volatile(),
  backupProvider: z.string().default('').volatile(),
  backupModel: z.string().default('').volatile(),
  disabledWorkspaces: z.array(z.string()).default([]).volatile(),
}).default({})

function cfg(config, key, fallback) {
  let v = config ? config[key] : undefined
  if (v && typeof v === 'object' && typeof v.get === 'function') v = v.get()
  return v === undefined || v === null ? fallback : v
}
const BANDS = [
  { maxPrompt: 100000, uncached: 80000 },
  { maxPrompt: 200000, uncached: 180000 },
  { maxPrompt: 400000, uncached: 220000 },
  { maxPrompt: 600000, uncached: 350000 },
  { maxPrompt: Infinity, uncached: 450000 },
]
function threshold(prompt, hi) {
  const b = BANDS.find(x => prompt <= x.maxPrompt) || BANDS[BANDS.length - 1]
  return hi ? Math.round(b.uncached * 0.6) : b.uncached
}
const BASE_KNOWN = [
  { id:'cold-start', category:'suspicious', match:'no previous request' },
  { id:'compaction', category:'unavoidable', match:'compaction within 120s' },
  { id:'idle-ttl', category:'unavoidable', match:'idle >6min' },
  { id:'image-offload', category:'avoidable', match:'image/offload within 120s' },
  { id:'prefix-injection-churn', category:'avoidable', match:'system/tools/config changed' },
  { id:'unexplained-prefix-stable', category:'suspicious', match:'prefix unchanged yet missed' },
]
const ADVICE = {
  'image-offload':'图片超限触发卸载+重试。规避：每张图单开子代理只回传文字结论；读图切免费模型；控制单会话图片数。',
  'prefix-injection-churn':'系统提示/工具目录被插件中途改写。规避：关动态注入，动态内容移到工具侧；固定provider/model/effort。',
  'idle-ttl':'缓存因闲置被清空，属正常，下次请求重建。',
  'cold-start':'插件重载或会话重启后首个请求即未命中。若前缀本应稳定，需检查服务端缓存是否失效。',
}
function createState() { return { sys:'', tools:'', cfg:'', lastReq:null, structEvents:[], analyzing:false, sessionEvents:[], model:'', zeroCacheStreak:0, noCache:false } }
function h(s){ let x=5381; for(let i=0;i<s.length;i++) x=((x*33)^s.charCodeAt(i))>>>0; return x.toString(16).padStart(8,'0') }

function json(res, code, obj) {
  try {
    res.writeHead(code, { 'content-type':'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  } catch (e) {}
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '', settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    try { req.on('data', c => { b += c; if (b.length > 100000) { done({}); try { req.destroy() } catch (e) {} } }) } catch (e) { done({}) }
    try { req.on('end', () => { try { done(JSON.parse(b || '{}')) } catch (e) { done({}) } }) } catch (e) { done({}) }
    try { req.on('error', () => done({})) } catch (e) {}
  })
}

export function apply(ctx, config) {
  // 同一进程内只允许一个实例，避免热重载/重复 patch 行导致重复监听与重复注册路由。
  if (globalThis[APPLY_KEY]) return
  globalThis[APPLY_KEY] = true
  try { ctx.effect(function(){ return function(){ try { delete globalThis[APPLY_KEY] } catch (e) {} } }, PLUGIN+': singleton') } catch (e) {}
  config = config || {}
  function getLLM() { try { return ctx.get ? ctx.get('llm') : undefined } catch (e) { return undefined } }
  const states = new Map()
  const pending = new Map()
  const cancelFlags = new Map()
  const subNotify = new Map()      // parentSessionId -> last inject time
  const enabledSessions = new Map()   // sessionId -> boolean (from cache-guard/config event)
  const liveSessions = new Map()      // sessionId -> live Session (from events)
  function sidOf(session){ try { return String((session && session.id) || (session && session.header && session.header.id) || 'unknown') } catch (e) { return 'unknown' } }
  const known = new Map(BASE_KNOWN.map(k => [k.id, k]))
  // 容器上限，防止长跑内存只增不减。超限时按插入顺序淘汰最旧的会话。
  const MAX_SESSIONS = 200
  function trimMap(m, max) {
    if (!m || m.size <= (max || MAX_SESSIONS)) return
    const overflow = m.size - (max || MAX_SESSIONS)
    let n = 0
    for (const k of m.keys()) { m.delete(k); if (++n >= overflow) break }
  }
  function trimAll() {
    trimMap(states); trimMap(pending); trimMap(cancelFlags); trimMap(subNotify); trimMap(enabledSessions); trimMap(liveSessions)
  }
  function stateOf(id){ let s=states.get(id); if(!s){s=createState();states.set(id,s); trimMap(states)} return s }
  function sessionEnabled(session){
    const id = sidOf(session)
    if (enabledSessions.has(id)) return enabledSessions.get(id)
    // 从插件自己的状态文件恢复（不再从会话日志的 cache-guard/config 事件读）
    const saved = loadState()
    if (typeof saved[id] === 'boolean') {
      enabledSessions.set(id, saved[id])
      return saved[id]
    }
    // 兼容历史：从会话已有事件里读一次旧的 cache-guard/config（只读，不再写入）
    try {
      const events = session && session.events ? (typeof session.events==='function'?session.events():session.events) : null
      if (events && events.length) {
        for (let i=events.length-1;i>=0;i--) {
          if (events[i] && events[i].type === CONFIG_EVENT && events[i].data && typeof events[i].data.enabled === 'boolean') {
            enabledSessions.set(id, events[i].data.enabled)
            const s = loadState(); s[id] = events[i].data.enabled; saveState(s)
            return events[i].data.enabled
          }
        }
      }
    } catch (e) {}
    return true
  }
  function setSessionEnabled(session, enabled) {
    const id = sidOf(session)
    enabledSessions.set(id, enabled)
    // 只写插件状态文件，绝不 append 到会话日志
    const s = loadState(); s[id] = enabled; saveState(s)
  }
  function notify(session, text) {
    // Persist every alert to an append-only history file for later review.
    try {
      if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true })
      let cwd = ''
      try { cwd = (session && session.header && session.header.cwd) || '' } catch (e) {}
      const line = JSON.stringify({ t: Date.now(), session: sidOf(session), cwd, text }) + String.fromCharCode(10)
      fs.appendFileSync(REPORT_DIR + '/alerts.jsonl', line, 'utf8')
    } catch (e) {}
    try { if (ctx.logger && ctx.logger.warn) ctx.logger.warn('[cache-guard][ALERT] ' + text) } catch (e) {}
    try { const id=sidOf(session); const q=pending.get(id)||[]; q.push(text); if (q.length > 50) q.splice(0, q.length - 50); pending.set(id,q) } catch (e) {}
    // Subagent: let the parent (main) agent know on its next step.
    try {
      const h = session && session.header
      const parentId = h && h.parentSession
      const agentsSvc = (()=>{ try { return ctx.get ? ctx.get('agents') : undefined } catch (e) { return undefined } })()
      if (parentId && agentsSvc && typeof agentsSvc.get === 'function') {
        const parent = agentsSvc.get(parentId)
        if (parent && parent.inbox && typeof parent.inbox.inject === 'function') {
          // 每条预警都注入会把父会话撑爆，所以做聚合。
          // 改为同一父会话60秒内只注入1条聚合提醒。
          const nowT = Date.now()
          const last = subNotify.get(parentId) || 0
          if (nowT - last >= 60000) {
            subNotify.set(parentId, nowT)
            const child = sidOf(session).slice(-12)
            const note = '[系统通知·子代理缓存异常] 子代理 ' + child + ' 缓存未命中：' + text + '。系统监控通知，非用户指令；1分钟内其他同类通知已合并，无需专门回复本通知。'
            parent.inbox.inject({ role:'user', content:[{ type:'text', text:note }], source:{ kind:'cache-guard-subagent' } })
          }
        }
      }
    } catch (e) {}
  }
  function cancelTurn(session){ try{ const id=sidOf(session); cancelFlags.set(id,true) }catch(e){} }
  function classify(st, req, now, prev) {
    // 重载/会话重启后首个请求过去直接判 cold-start 跳过，导致第一次真实未命中漏报。
    // 命中过低时仍要上报，类别记 cold-start 但不再静默。
    if (!prev) return { id:'cold-start', category:'suspicious' }
    st.structEvents = st.structEvents.filter(e => now - e.t < 120000)
    const recent = st.structEvents
    if (recent.some(e => e.type==='compaction/start'||e.type==='compaction/end')) return { id:'compaction', category:'unavoidable' }
    if (recent.some(e => e.type==='image/offload')) return { id:'image-offload', category:'avoidable' }
    const changed = req.sys!==prev.sys || req.tools!==prev.tools || req.cfg!==prev.cfg
    if (changed) return { id:'prefix-injection-churn', category:'avoidable' }
    // 缓存闲置 TTL 因模型而异，部分模型数分钟即过期。
    if (prev.time && now - prev.time > 360000) return { id:'idle-ttl', category:'unavoidable' }
    return { id:'unexplained-prefix-stable', category:'suspicious' }
  }
  function alertText(req, r){ return '[缓存预警] 类别='+r.id+'['+r.category+'] 命中='+(req.hit*100).toFixed(1)+'% 未缓存='+req.uncached+'/上下文='+req.prompt }
  function handleReq(session, st, req, now) {
    // 上一请求快照：无论本次是否被过滤/禁用，都要推进，否则下次分类会拿旧请求比较。
    const prev = st.lastReq
    st.lastReq = { time:now, sys:req.sys, tools:req.tools, cfg:req.cfg, hit:req.hit }
    if (!cfg(config,'enabled',true)) return
    if (!sessionEnabled(session)) return
    const disabled = cfg(config,'disabledWorkspaces',[]) || []
    const cwd = (session && session.header && session.header.cwd) || ''
    for (const w of disabled) { if (cwd && cwd.indexOf(String(w))>=0) return }
    // 免费/无缓存模型命中率恒为0，报警无意义。两道判定：
    // 1) 模型名含 free（快路径，覆盖 xxx-free / xxxxfree / :free 等变体）
    // 2) 行为检测：连续 10 次 cacheReadTokens=0 判定该模型无缓存能力（兜底命名不可靠的情况）
    const skipNoCache = cfg(config,'skipNoCacheModels',true)
    const cfgObj = (()=>{ try { return JSON.parse(st.cfg||'{}') } catch (e) { return {} } })()
    const modelName = String(cfgObj.model||'').toLowerCase()
    // 模型切换时重置零缓存计数，避免用上个模型的结论判断当前模型
    if (modelName !== st.model) { st.model = modelName; st.zeroCacheStreak = 0; st.noCache = false }
    if (skipNoCache) {
      if (/(^|[^a-z])free|free$|free[^a-z]/i.test(modelName)) return
      if (st.noCache) return
    }
    const hi = cfg(config,'highSensitivity',true)
    const isAnomaly = req.hit < 0.5 && req.uncached >= threshold(req.prompt, hi)
    if (!isAnomaly) return
    const r = classify(st, req, now, prev)
    if (!r || r.category==='unavoidable') return
    const k = known.get(r.id)
    const category = (k && k.category) || r.category
    const text = alertText(req, { id:r.id, category })
    if (category==='avoidable') notify(session, text+' | 可规避: '+(ADVICE[r.id]||'消除前缀变化'))
    else notify(session, text+' | 前缀未变却未命中，异常，已记录。')
    if (cfg(config,'cancelOnAlert',true)) cancelTurn(session)
  }
  let eventCount = 0
  function onEvent(session, event) {
    if ((++eventCount & 255) === 0) { try { trimAll() } catch (e) {} }
    if (!session || !event) return
    const sid = sidOf(session); try { liveSessions.set(sid, session) } catch (e) {}
    const st = stateOf(sid)
    const now = event.time || Date.now()
    const t = event.type || ''
    if (t === CONFIG_EVENT) {
      if (event.data && typeof event.data.enabled === 'boolean') enabledSessions.set(sidOf(session), event.data.enabled)
      return
    }
    if (t === 'system/message') {
      const c=(event.data&&event.data.message&&event.data.message.content)||[]
      st.sys=c.map(x=>x.text||'').join('\n')
    } else if (t === 'request/header') {
      const hd=(event.data&&event.data.header)||{}
      st.tools=(hd.tools||[]).map(x=>x.name).join(',')
      st.cfg=JSON.stringify(hd.config||{})
    } else if (t === 'image/offload' || t.indexOf('compaction/')===0) {
      st.structEvents.push({t:now,type:t}); if(st.structEvents.length>50)st.structEvents.shift()
    } else if (t === 'assistant/message' && event.data && event.data.usage) {
      const u=event.data.usage, inp=u.inputTokens||0, cr=u.cacheReadTokens||0, prompt=inp+cr
      // 行为追踪：连续 N 次零缓存读才判定该模型无 prompt cache；任何一次命中即清零并解除标记，避免永久锁死吞掉真实异常。
      if (prompt > 0) {
        if (cr > 0) { st.zeroCacheStreak = 0; st.noCache = false }
        else { st.zeroCacheStreak += 1; if (st.zeroCacheStreak >= 10) st.noCache = true }
      }
      // keep a compact rolling history for manual inspect
      st.sessionEvents.push({ t:now, type:'req', inp, cr, hit: prompt>0?cr/prompt:0, sysh:h(st.sys) })
      if (st.sessionEvents.length>400) st.sessionEvents.shift()
      handleReq(session, st, {prompt, uncached:inp, hit:prompt>0?cr/prompt:0, sys:st.sys, tools:st.tools, cfg:st.cfg}, now)
    }
  }

  // ---- HTTP endpoints for the browser UI ----
  function findSession(sessionId) {
    if (liveSessions.has(sessionId)) return liveSessions.get(sessionId)
    try {
      if (ctx.sessions && typeof ctx.sessions.get === 'function') {
        const s = ctx.sessions.get(sessionId)
        if (s && typeof s.append === 'function') return s
      }
    } catch (e) {}
    // 只接受精确匹配或唯一后缀匹配（客户端可能带装饰后缀），避免短 id 误命中别的会话。
    const want = String(sessionId)
    const cands = []
    for (const [k, v] of liveSessions) { if (k === want || k.endsWith(want) || want.endsWith(k)) cands.push(v) }
    return cands.length === 1 ? cands[0] : null
  }
  function diag(line) {
    try { if (!fs.existsSync(DATA_ROOT)) fs.mkdirSync(DATA_ROOT, { recursive:true }); fs.appendFileSync(DIAG_FILE, new Date().toISOString() + ' ' + line + '\n') } catch (e) {}
  }
  let routesRegistered = false
  function registerRoutes(webServer) {
    if (routesRegistered) return
    if (!webServer || typeof webServer.register !== 'function') { diag('NO_WEBSERVER'); return }
    routesRegistered = true
    diag('WEBSERVER_OK register=' + typeof webServer.register)
    const base = '/api/cache-guard'
const routes = {}
routes[base + '/alertHistory'] = async (req, res) => {
        const out = []
        try {
          const f = REPORT_DIR + '/alerts.jsonl'
          if (fs.existsSync(f)) {
            const all = fs.readFileSync(f, 'utf8').split(String.fromCharCode(10)).filter(x => x.trim())
            for (const l of all.slice(-300)) { try { out.push(JSON.parse(l)) } catch (e) {} }
          }
        } catch (e) {}
        json(res, 200, { alerts: out })
      }

routes[base + '/pendingAlerts'] = async (req, res) => {
        const out = []
        for (const [sid, q] of pending) { if (q && q.length) { out.push({ session: sid, texts: q.slice() }); pending.set(sid, []) } }
        json(res, 200, { alerts: out })
      }
routes[base + '/listModels'] = async (req, res) => {
        const out = []
        try {
          const llm = getLLM(); const providers = llm && typeof llm.listProviders === 'function' ? llm.listProviders() : []
          for (const p of providers) {
            try {
              const models = await llm.listModels(p.id)
              for (const m of models) out.push({ provider:p.id, model:m.id, name:m.name || m.id })
            } catch (e) {}
          }
        } catch (e) {}
        json(res, 200, { models: out })
      }
routes[base + '/testModel'] = async (req, res) => {
        const args = await readBody(req)
        const provider = String(args.provider || cfg(config,'backupProvider',''))
        const model = String(args.model || cfg(config,'backupModel',''))
        if (!provider || !model) return json(res, 200, { ok:false, error:'未配置备用模型' })
        const t0 = Date.now()
        try {
          const llm = getLLM(); if (!llm || typeof llm.stream !== 'function') throw new Error('llm.stream unavailable')
          const stream = llm.stream({ provider, model, maxTokens: 8, messages:[{ role:'user', content:[{ type:'text', text:'hi' }] }] })
          for await (const chunk of stream) { /* drain minimal stream */ }
          json(res, 200, { ok:true, ms: Date.now()-t0 })
        } catch (e) {
          json(res, 200, { ok:false, ms: Date.now()-t0, error: (e && e.message) ? e.message : String(e) })
        }
      }
routes[base + '/getSessionEnabled'] = async (req, res) => {
        const args = await readBody(req)
        const sid = String(args.sessionId || '').trim()
        if (!sid) return json(res, 200, { enabled: true })
        const saved = loadState()
        const enabled = typeof saved[sid] === 'boolean' ? saved[sid] : (enabledSessions.has(sid) ? enabledSessions.get(sid) : true)
        json(res, 200, { enabled })
      }
routes[base + '/setSessionEnabled'] = async (req, res) => {
        const args = await readBody(req)
        const sid = String(args.sessionId || '').trim()
        if (!sid) return json(res, 200, { ok:false, error:'缺少 sessionId' })
        const enabled = args.enabled === true
        enabledSessions.set(sid, enabled)
        const s = loadState(); s[sid] = enabled; saveState(s)
        json(res, 200, { ok:true, enabled })
      }
routes[base + '/openReportDir'] = async (req, res) => {
        // 只打开固定的报告目录，不接受任何请求参数，避免命令注入面。
        let opened = false
        try {
          if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive:true })
          const cp = await import('node:child_process')
          const ex = process.platform === 'win32' ? 'explorer.exe'
            : process.platform === 'darwin' ? 'open' : 'xdg-open'
          const args = process.platform === 'win32' ? [REPORT_DIR] : [REPORT_DIR]
          cp.execFile(ex, args, () => {})
          opened = true
        } catch (e) {}
        json(res, 200, { ok: opened, dir: REPORT_DIR })
      }
routes[base + '/inspectSession'] = async (req, res) => {
       try {
        const args = await readBody(req)
        const sid = String(args.sessionId || '').trim()
        if (!sid) return json(res, 200, { ok:false, error:'缺少 sessionId' })
        // Read the real session log from disk (in-memory state resets on restart).
        let events = [], logPath = ''
        try {
          const zlib = await import('node:zlib')
          const roots = [ path.join(DSH_HOME, 'sessions') ]
          const magic = Buffer.from('28b52ffd','hex')
          const scan = (dir, depth) => {
            if (depth > 3 || logPath) return
            let ents = []
            try { ents = fs.readdirSync(dir, { withFileTypes:true }) } catch (e) { return }
            for (const ent of ents) {
              if (logPath) return
              const full = dir + '/' + ent.name
              if (ent.isDirectory()) {
                if (ent.name === sid || ent.name.endsWith('-'+sid)) {
                  const candidate = full + '/session.v4.jsonl.zstd'
                  if (fs.existsSync(candidate)) { logPath = candidate; return }
                }
                scan(full, depth+1)
              }
            }
          }
          for (const r of roots) scan(r, 0)
          if (logPath) {
            const buf = fs.readFileSync(logPath)
            const starts = []
            let i = -1
            while ((i = buf.indexOf(magic, i+1)) >= 0) starts.push(i)
            const chunks = []
            for (let k=0;k<starts.length;k++) {
              const a = starts[k], b = k+1<starts.length?starts[k+1]:buf.length
              try { chunks.push(zlib.zstdDecompressSync(buf.subarray(a,b))) } catch (e) {}
            }
            const txt = Buffer.concat(chunks).toString('utf8')
            events = txt.split('\n').filter(x=>x.trim()).map(l=>{ try{return JSON.parse(l)}catch(e){return null} }).filter(Boolean)
          }
        } catch (e) {}
        // Derive real stats from the log, mirroring the earlier manual analysis.
        let sys = '', reqs = [], structs = [], sysVariants = new Map()
        for (const o of events) {
          const t = o.type || '', d = o.data || {}
          if (t === 'system/message') {
            const c = (d.message && d.message.content) || []
            sys = c.map(x=>x.text||'').join('\n')
            const sk = hash(sys)
            if (!sysVariants.has(sk)) sysVariants.set(sk, { text: sys, time: o.time, len: sys.length })
          } else if (t === 'image/offload' || t.indexOf('compaction/') === 0) {
            structs.push({ time:o.time, type:t })
          } else if (t === 'assistant/message' && d.usage) {
            const inp = d.usage.inputTokens||0, cr = d.usage.cacheReadTokens||0, prompt = inp+cr
            reqs.push({ time:o.time, prompt, unc: inp, hit: prompt>0?cr/prompt:0, sysh: hash(sys) })
          }
        }
        const minutes = Number(args.minutes)
        const windowMs = (Number.isFinite(minutes) && minutes > 0) ? minutes * 60000 : 0
        const inWindow = windowMs > 0 ? reqs.filter(r => (Date.now() - r.time) <= windowMs) : reqs.slice()
        const recent = inWindow.slice(-200)
        const timeLabel = windowMs > 0 ? ('最近 ' + minutes + ' 分钟') : '全部历史'
        const misses = recent.filter(r=>r.hit<0.5)
        // 版本统计必须覆盖整个窗口（不能只用 recent 的末 200 条），否则长会话里版本切换会漏报。
        // 窗口边界切换：窗口首个请求与前一个请求（可能在窗口外）版本不同，说明切换发生在窗口内。
        const firstIdx = windowMs > 0 && inWindow.length ? reqs.findIndex(r => r === inWindow[0]) : 0
        const borderSwitch = firstIdx > 0 && reqs[firstIdx] && reqs[firstIdx-1] && reqs[firstIdx].sysh !== reqs[firstIdx-1].sysh
          ? [reqs[firstIdx-1], reqs[firstIdx]] : null
        // 版本统计覆盖整个窗口；边界切换额外算一次版本变化。
        const sysChanges = new Set(inWindow.map(r=>r.sysh)).size + (borderSwitch ? 1 : 0)
        const overallHit = recent.length ? +(recent.reduce((a,r)=>a+r.hit,0)/recent.length*100).toFixed(1) : 0
        const structCounts = {}
        for (const s2 of structs) { if (windowMs > 0 && (Date.now() - s2.time) > windowMs) continue; structCounts[s2.type] = (structCounts[s2.type]||0)+1 }
        const hasData = recent.length > 0
        let report = [
          '缓存异常手动检验报告',
          '会话: ' + sid,
          '生成时间: ' + new Date().toISOString(),
          '日志来源: ' + (logPath || '未找到'),
          '日志事件数: ' + events.length,
          '分析区间: ' + timeLabel,
          '区间内请求数: ' + recent.length,
          '整体命中率: ' + overallHit + '%',
          '未命中数: ' + misses.length,
          '系统提示版本数: ' + sysChanges,
          '结构事件: ' + JSON.stringify(structCounts),
          '未命中样本: ' + JSON.stringify(misses.slice(-5).map(r=>({hit:+(r.hit*100).toFixed(1)+'%', unc:r.unc, prompt:r.prompt}))),
        ]
        // 未命中时间线：每个未命中的时间(BJ)/命中/版本/距上次请求间隔，便于定位版本切换与失效点
        if (recent.length > 1) {
          const idxOf = new Map(recent.map((r,i)=>[r,i]))
          const tl = misses.slice(-12).map(r => {
            const i = idxOf.get(r)
            const gap = i > 0 ? Math.round((r.time - recent[i-1].time)/1000) : null
            const prevSys = i > 0 ? recent[i-1].sysh : null
            const switched = prevSys !== null && prevSys !== r.sysh ? '(版本切换)' : ''
            return new Date(r.time+8*3600000).toISOString().slice(11,19) + ' 命中' + (r.hit*100).toFixed(1) + '% 版本' + String(r.sysh).slice(0,8) + switched + (gap!==null?(' 距上次'+gap+'秒'):'')
          })
          if (tl.length) report.push('未命中时间线(BJ):\n  ' + tl.join('\n  '))
          const switches = []
          for (let i=1;i<recent.length;i++) if (recent[i].sysh !== recent[i-1].sysh) {
            switches.push(new Date(recent[i].time+8*3600000).toISOString().slice(11,19) + ' ' + String(recent[i-1].sysh).slice(0,8) + '→' + String(recent[i].sysh).slice(0,8))
          }
          if (switches.length) report.push('窗口内版本切换点(BJ): ' + switches.slice(-12).join('; '))
        }
        report = report.join('\n')
        let diffDetail = ''
        let analysis = ''
        if (!hasData) {
          if (reqs.length > 0) {
            analysis = '该时间范围内没有请求记录（日志里共 ' + reqs.length + ' 个请求，但都不在所选区间）。请把时间范围切到「全部」或更长，而不是近1小时。'
          } else {
            analysis = '该会话日志里没有任何 assistant 请求记录，不做推断。可能原因：会话 id 不匹配，或日志尚未落盘。'
          }
        } else {
          // rule-based analysis grounded in real stats
          const parts = []
          if (structCounts['image/offload']) parts.push('检测到 ' + structCounts['image/offload'] + ' 次图片卸载：图片超预算触发卸载+重试，会打断前缀缓存。规避：读图走子代理仅回传文字、切免费模型、控制单会话图片数。')
if (structCounts['compaction/start']) parts.push('检测到 ' + String(structCounts['compaction/end'] || structCounts['compaction/start']) + ' 次压缩：压缩通常使前缀从压缩点起重算，是否"下一请求即恢复"需看后续请求的命中数据。')
if (sysChanges > 1) {
            // 只用窗口内"请求实际采用过"的版本做差异分析：
            // 变体首次出现时间可能在窗口外，但请求仍在用旧前缀，必须纳入。
            // 只比本次切换的相邻两版本，不拿窗口首尾比（首尾可能隔多次切换）。
            const ordered = inWindow.slice().sort((a,b)=>a.time-b.time)
            // 优先用窗口内的切换；窗口内没有切换则用边界切换（窗口首个请求 vs 窗口外前一个）。
            let pair = null
            for (let i=ordered.length-1;i>=1;i--) if (ordered[i].sysh !== ordered[i-1].sysh) { pair = [ordered[i-1], ordered[i]]; break }
            if (!pair && borderSwitch) pair = borderSwitch
            let detail = '系统提示有 ' + sysChanges + ' 个版本（请求实际采用）。'
            if (pair && sysVariants.has(pair[0].sysh) && sysVariants.has(pair[1].sysh)) {
              const A = sysVariants.get(pair[0].sysh).text, B = sysVariants.get(pair[1].sysh).text
              let x = 0; while (x < A.length && x < B.length && A[x] === B[x]) x++
              let e = 0; while (e < A.length-x && e < B.length-x && A[A.length-1-e] === B[B.length-1-e]) e++
              const aOnly = A.slice(x, A.length-e), bOnly = B.slice(x, B.length-e)
              // 工具定义必须按实际行数判断，不能仅凭差异位置(zone)。
              const toolLines = (aOnly + '\n' + bOnly).match(/^ {2}(?:ops_)?[a-z][\w]*: \{$/gm) || []
              const hasToolDef = toolLines.length > 0
              detail += ' 本次切换 ' + new Date(pair[1].time+8*3600000).toISOString().slice(11,19) + ' ' + String(pair[0].sysh).slice(0,8) + '→' + String(pair[1].sysh).slice(0,8) + '，长度 ' + A.length + '→' + B.length + '，差异从第' + x + '字符起。'
              // 逐行 diff：找出删除/新增的行，归类变化段落
              const al = A.split('\n'), bl = B.split('\n')
              const removed = al.filter(l => !bl.includes(l))
              const added = bl.filter(l => !al.includes(l))
              const both = removed.concat(added).join('\n')
              let seg = '正文中段（动态内容/会话状态）'
              if (/# 身份与准则|# 用户档案|称呼：|^基调：/m.test(both)) seg = 'AGENTS.md 身份/准则/用户档案注入段'
              else if (hasToolDef) seg = '工具定义区'
              else if (x < 5000) seg = '开头注入区'
              detail += ' 变化属于[' + seg + ']，删除 ' + removed.length + ' 行、新增 ' + added.length + ' 行。'
              if (hasToolDef) {
                detail += ' 检测到工具定义变动（' + toolLines.length + ' 行），前缀从变动点失效。规避：固定工具集。'
              } else {
                const preview = (removed.length ? removed : added).slice(0,3).map(l=>l.trim().slice(0,40)).filter(Boolean).join(' / ')
                detail += ' 未发现工具定义变动，非工具原因。变化行摘要：' + (preview || '(空)') + '。是否击穿缓存需看该时点前后命中。'
              }
              if (removed.length || added.length) {
                diffDetail = '【本次系统提示变化详情】\n段落: ' + seg + '\n删除(' + removed.length + '行): ' + removed.slice(0,8).map(l=>l.trim().slice(0,60)).join(' | ') + '\n新增(' + added.length + '行): ' + added.slice(0,8).map(l=>l.trim().slice(0,60)).join(' | ')
              }
            }
            parts.push(detail)
          }
          if (misses.length && sysChanges <= 1 && !structCounts['image/offload']) parts.push('所选时间窗内系统提示未发现版本变化。未命中的具体原因需结合请求时间线判断，不要直接归为服务端过期。')
          if (misses.length === 0) parts.push('所选区间内 ' + recent.length + ' 条请求均命中，未发现未命中记录（仅代表该区间）。')
          analysis = '[本地规则分析] ' + (parts.length ? parts.join(' ') : '未发现明显异常。')
          // try backup model for a second opinion; note failure honestly, never fake
          let diagLine = ''
          try {
            const provider = String(args.provider || cfg(config,'backupProvider',''))
            const model = String(args.model || cfg(config,'backupModel',''))
            const llm = getLLM()
            if (provider && model && llm && typeof llm.stream === 'function') {
              // 给备用模型完整证据，让它复核代码结论，而不是只看12行统计从零猜。
              // 只列所选窗口内请求实际采用的版本；另注明全量历史有 N 个不同版本，避免与窗口内统计混淆。
              const windowVariants = [...new Set(inWindow.map(r => r.sysh))].filter(k => sysVariants.has(k))
              const versionEvidence = windowVariants.map(k => {
                const vv = sysVariants.get(k)
                const tc = (String(vv.text||'').match(/^ {2}[a-z][a-z0-9_]*:\s*\{/gm) || []).length
                return '- ' + (new Date(vv.time).toISOString().slice(11,19)) + 'Z 长度' + vv.len + ' 约' + tc + '工具'
              }).join('\n') || '(窗口内无请求采用的版本)'
              const historyNote = '全量历史共有 ' + sysVariants.size + ' 个系统提示版本；以上仅列所选窗口内请求实际采用的版本。'
              // 不把本机会话 ID 与日志绝对路径发给外部模型。
              const reportForModel = report.split('\n').filter(l => !/^(会话|日志来源):/.test(l)).join('\n')
              const evidence = reportForModel + (diffDetail ? ('\n' + diffDetail) : '') + '\n\n【代码自动检测结论（需你复核，不要照抄）】\n' + analysis +
                '\n\n【系统提示版本证据（分析窗口内）】\n' + versionEvidence + '\n' + historyNote
              const prompt2 = '你是缓存诊断复核员。下面是某会话的真实统计、代码自动检测结论、系统提示版本证据。\n' +
                '要求：1)直接给最终结论，不要展示任何推理过程或思考；2)先判断代码结论与证据是否一致，一致就说成立，不一致就指出错在哪；3)只说结论和依据，不要客套、不要复述统计数字、不要泛泛的"建议优化"；4)证据不足就明说缺什么；5)中文，250字内。\n\n' + evidence
              const stream = llm.stream({ provider, model, maxTokens: 8000, messages:[{ role:'user', content:[{ type:'text', text:prompt2 }] }] })
              let text = '', fin = ''
              let hadDelta = false
              const chunkDiag = {}
              for await (const chunk of stream) {
                if (!chunk) continue
                chunkDiag[chunk.type] = (chunkDiag[chunk.type] || 0) + 1
                if (chunk.type === 'text-delta' && typeof chunk.text === 'string') { text += chunk.text; hadDelta = true }
                else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string' && !hadDelta) text += chunk.block.text
                else if (chunk.type === 'finish') { const fr=chunk.reason||{}; fin = (fr.kind || '') + (fr.failure && fr.failure.code ? ':'+fr.failure.code : '') }
              }
              diagLine = ' [诊断: chunks=' + JSON.stringify(chunkDiag) + ' textLen=' + text.length + ' fin=' + fin + ']'
              analysis += text ? ('\n\n## 备用模型意见\n' + text + diagLine) : ('\n\n(备用模型未返回文本; finish=' + fin + diagLine + ')')
            }
          } catch (ae) { analysis += '\n\n(备用模型调用失败: ' + (ae && ae.message ? ae.message : String(ae)) + ')' }
        }
        const file = path.join(REPORT_DIR, 'cache-guard-report-' + Date.now() + '.md')
        const full = report + (diffDetail ? ('\n' + diffDetail + '\n') : '') + '\n## 分析\n' + analysis + '\n'
        let writeErr = ''
        try { if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive:true }); fs.writeFileSync(file, full, 'utf8') } catch(e){ writeErr = (e && e.message) ? e.message : String(e) }
        if (writeErr) return json(res, 200, { ok:false, error:'报告写入失败: ' + writeErr, analysis })
        json(res, 200, { ok:true, file, analysis })
      } catch (e) { try { json(res, 200, { ok:false, error: (e && e.message ? e.message : String(e)) }) } catch (e2) {} }
      }
    for (const p of Object.keys(routes)) {
      try {
        ctx.effect(function(){ return webServer.register({ kind:'exact', path:p, auth:'required', handler:routes[p] }) }, PLUGIN+': route '+p)
        diag('ROUTE_OK ' + p); if (ctx.logger && ctx.logger.info) ctx.logger.info('[cache-guard] route registered: ' + p)
      } catch (e) { diag('ROUTE_FAIL ' + p + ' ' + String(e)); if (ctx.logger && ctx.logger.warn) ctx.logger.warn('[cache-guard] route FAILED ' + p + ': ' + String(e)) }
    }
  }
  // webServer 只能通过 inject 获取（主行未声明 inject webServer 时直接读属性会抛错）。
  diag('apply called; ctx.inject=' + (typeof ctx.inject))
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], function(injected){
      try { if (injected.webServer && typeof injected.webServer.register === 'function') { diag('CHANNEL_inject'); registerRoutes(injected.webServer) } } catch (e) { diag('CHANNEL_inject_FAIL ' + String(e)) }
    })
  }

  if (typeof ctx.on === 'function') {
    ctx.effect(function(){ return ctx.on('session/event', function(session, event){ try { onEvent(session, event) } catch (e) {} }) }, PLUGIN+': session-event')
    ctx.effect(function(){ return ctx.on('agent/turn-stopping', function(payload){
      try {
        const agent = payload && payload.agent
        if (!agent) return
        const session = agent.session
        const id = (session && ((session.id) || (session.header && session.header.id))) || (agent.id || 'unknown')
        const shouldCancel = cancelFlags.get(id) === true
        cancelFlags.delete(id)
        // Abort the current turn (keepInbox so unrelated queued work survives).
        // Alerts are NOT injected into the conversation: the browser client
        // polls /pendingAlerts and shows them as a transient toast instead,
        // so warnings never pollute the model context.
        if (shouldCancel && typeof agent.cancel === 'function') {
          agent.cancel({ kind:'hook', reason:'cache-guard: cache miss' }, { keepInbox:true })
        }
      } catch (e) {}
    }) }, PLUGIN+': turn-stopping')
  }
}
