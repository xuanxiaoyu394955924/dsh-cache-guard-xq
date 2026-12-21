window.__ModuleLoader__.load({
  id: 'dsh-cache-guard-xq',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useCallback, useSyncExternalStore, useEffect } = React

    // configForms 命名空间是 include:<row/definition name>，不是 npm 包名。
    const SETTINGS_NS = 'include:cache-guard-xq'
    let formsService, activeNs
    function currentNs() {
      const served = formsService?.describe?.()?.getSnapshot?.()?.view?.namespaces
      if (Array.isArray(served)) {
        const m = served.find(r => r.ns === SETTINGS_NS)
          || served.find(r => typeof r.ns === 'string' && r.ns.indexOf('cache-guard') >= 0 && r.ns.indexOf('routes') < 0)
          || served.find(r => typeof r.ns === 'string' && r.ns.indexOf('cache-guard') >= 0)
        if (m?.ns) { activeNs = m.ns; return m.ns }
      }
      return activeNs ?? SETTINGS_NS
    }
    function currentForm() {
      if (!formsService || typeof formsService.get !== 'function') return undefined
      try { return formsService.get(currentNs()) } catch (e) { return undefined }
    }
    async function api(path, body) {
      try {
        const r = await fetch('/api/cache-guard/' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: body === undefined ? {} : { 'content-type':'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        const raw = await r.text()
        if (!r.ok) return { ok:false, error: 'HTTP ' + r.status + (r.status >= 500 ? ' 服务端错误' : '') }
        if (!raw || !raw.trim()) return { ok:false, error: '空响应 (HTTP ' + r.status + ')' }
        try { return JSON.parse(raw) } catch (e) { return { ok:false, error: '响应格式异常 (HTTP ' + r.status + ')' } }
      } catch (e) { return { ok:false, error: String(e) } }
    }
    const card = { display:'flex', flexDirection:'column', gap:'14px', maxWidth:'720px' }
    const row = { display:'flex', alignItems:'flex-start', justifyContent:'space-between', gap:'16px' }
    const lab = { display:'flex', flexDirection:'column', gap:'3px' }
    const ttl = { fontSize:'13px', lineHeight:'20px' }
    const hint = { fontSize:'12px', lineHeight:'18px', color:'var(--dsw-alias-label-tertiary)' }
    const inp = { font:'inherit', fontSize:'13px', width:'220px', padding:'4px 8px', borderRadius:'6px', border:'0.5px solid var(--dsw-alias-border-l3)', background:'var(--dsw-alias-bg-layer-1)', color:'var(--dsw-alias-label-primary)' }
    const btn = { font:'inherit', fontSize:'12px', padding:'4px 10px', borderRadius:'6px', border:'0.5px solid var(--dsw-alias-border-l3)', background:'var(--dsw-alias-bg-layer-2)', color:'var(--dsw-alias-label-primary)', cursor:'pointer' }
    function sw(checked, disabled) { return { position:'relative', width:'36px', height:'20px', flex:'0 0 auto', borderRadius:'10px', border:'none', cursor:disabled?'default':'pointer', padding:0, opacity:disabled?0.6:1, background:checked?'var(--dsw-alias-state-business-primary)':'var(--dsw-alias-border-l3)' } }
    function Toggle({ label, hint:text, checked, disabled, onToggle }) { return h('div',{style:row}, h('div',{style:lab}, h('span',{style:ttl},label), h('span',{style:hint},text)), h('button',{type:'button',role:'switch','aria-checked':checked,'aria-label':label,disabled,style:sw(checked,disabled),onClick:()=>onToggle(!checked)}, h('span',{style:{position:'absolute',top:'2px',left:checked?'18px':'2px',width:'16px',height:'16px',borderRadius:'50%',background:'#fff'}}))) }
    function TextField({ label, hint:text, value, disabled, onChange }) { return h('div',{style:row}, h('div',{style:lab}, h('span',{style:ttl},label), h('span',{style:hint},text)), h('input',{type:'text',style:inp,value:value??'',disabled,onChange:(e)=>onChange(e.target.value)})) }

    function GuardSettings(props) {
      const form = props.form ?? props.hooks?.form ?? currentForm()
      const subscribe = useCallback(l => form===undefined?()=>{}:form.subscribe(l), [form])
      const read = useCallback(()=>form?.getSnapshot(), [form])
      const snap = useSyncExternalStore(subscribe, read, read)
      const [models, setModels] = useState([])
      const [test, setTest] = useState(null)
      const [alerts, setAlerts] = useState([])
      async function loadAlerts() {
        const r = await api('alertHistory')
        setAlerts(Array.isArray(r.alerts) ? r.alerts.slice().reverse() : [])
      }
      useEffect(() => { api('listModels').then(r => setModels(Array.isArray(r.models)?r.models:[])) }, [])
      if (form === undefined) return h('div',{style:card}, h('p',{style:hint},'未找到配置命名空间。'))
      if (snap?.status !== 'ready') return h('p',{style:hint},'正在读取配置…')
      const value = snap.value ?? {}
      const writable = snap.writable !== false
      function write(k,v){ try{ form.set(k,v) }catch(e){} }
      const bp = value.backupProvider ?? ''
      const bm = value.backupModel ?? ''
      const modelValue = bp + '|' + bm
      const options = models.map(m => ({ v: m.provider+'|'+m.model, n: m.provider+' / '+(m.name||m.model) }))
      if (!options.some(o => o.v === modelValue)) options.unshift({ v: modelValue, n: modelValue + ' (当前)' })
      async function doTest() {
        setTest({ status:'running' })
        const parts = modelValue.split('|')
        const r = await api('testModel', { provider:parts[0], model:parts[1] })
        setTest({ status: r.ok ? 'ok' : 'fail', ms: r.ms, error: r.error })
      }
      return h('div',{style:card},
        h(Toggle,{label:'启用监控',hint:'全局开关；单个会话可在顶部页签单独关闭。',checked:value.enabled!==false,disabled:!writable,onToggle:v=>write('enabled',v)}),
        h(Toggle,{label:'高灵敏度',hint:'阈值按上下文分档并乘0.6。',checked:value.highSensitivity!==false,disabled:!writable,onToggle:v=>write('highSensitivity',v)}),
        h(Toggle,{label:'报警时取消后续',hint:'异常时取消当前 turn 的继续。',checked:value.cancelOnAlert!==false,disabled:!writable,onToggle:v=>write('cancelOnAlert',v)}),
        h('div',{style:row},
          h('div',{style:lab}, h('span',{style:ttl},'备用模型'), h('span',{style:hint},'未知情况分析/手动检验用。下拉选择。')),
          h('select',{style:inp,value:modelValue,disabled:!writable,onChange:e=>{const p=e.target.value.split('|');write('backupProvider',p[0]);write('backupModel',p[1]);setTest(null)}}, options.map(o=>h('option',{key:o.v,value:o.v},o.n))),
        ),
        h('div',{style:row}, h('div',{style:lab}, h('span',{style:ttl},'连通性测试'), h('span',{style:hint},'仅发“hi”、8 token、不进会话。')), h('button',{type:'button',style:btn,onClick:doTest},'测试')),
        test ? h('p',{style:hint}, test.status==='running'?'测试中…':test.status==='ok'?('成功 '+test.ms+'ms'):('失败: '+(test.error||'未知'))) : null,
        h(TextField,{label:'禁用工作区',hint:'路径子串，逗号分隔。',value:Array.isArray(value.disabledWorkspaces)?value.disabledWorkspaces.join(','):(value.disabledWorkspaces??''),disabled:!writable,onChange:v=>write('disabledWorkspaces',v.split(',').map(x=>x.trim()).filter(Boolean))}),
        h('div',{style:{borderTop:'0.5px solid var(--dsw-alias-border-l3)',paddingTop:'12px',display:'flex',flexDirection:'column',gap:'8px'}},
          h('div',{style:row}, h('div',{style:lab}, h('span',{style:ttl},'最近缓存预警'), h('span',{style:hint},'浮层一闪而过？在这里回看历史记录。')), h('button',{type:'button',style:btn,onClick:loadAlerts},'刷新')),
          alerts.length === 0 ? h('p',{style:hint},'暂无记录，点“刷新”加载。') : h('div',{style:{maxHeight:'220px',overflowY:'auto',fontSize:'12px',lineHeight:'18px'}}, alerts.slice(0,50).map((a,i)=>h('div',{key:i,style:{borderBottom:'0.5px solid var(--dsw-alias-border-l3)',padding:'4px 0'}}, h('span',{style:hint}, new Date(a.t).toLocaleString()+' ['+String(a.session||'').slice(-12)+'] '), h('div',null, a.text)))),
        ),
      )
    }

    // 原生 DOM 浮层：脱离 React 树与 header 层叠上下文，避免被会话区遮挡。
    function renderAlertOverlay(alerts, openSession) {
      try {
        if (typeof document === 'undefined') return
        const old = document.getElementById('cache-guard-alert-panel')
        if (old) old.remove()
        const oldBg = document.getElementById('cache-guard-alert-backdrop')
        if (oldBg) oldBg.remove()
        const backdrop = document.createElement('div')
        backdrop.id = 'cache-guard-alert-backdrop'
        backdrop.setAttribute('style', 'position:fixed;inset:0;z-index:2147483646;background:transparent')
        backdrop.onclick = () => { try { const p=document.getElementById('cache-guard-alert-panel'); if(p)p.remove(); backdrop.remove() } catch(e){} }
        const panel = document.createElement('div')
        panel.id = 'cache-guard-alert-panel'
        panel.setAttribute('style', 'position:fixed;right:18px;top:60px;z-index:2147483647;width:460px;max-height:420px;overflow-y:auto;padding:12px;border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l3,#ccc);box-shadow:0 4px 18px rgba(0,0,0,.18);font-size:12px;line-height:18px')
        const head = document.createElement('div')
        head.setAttribute('style', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px')
        const title = document.createElement('strong')
        title.textContent = '最近缓存预警（共 ' + alerts.length + ' 条）'
        const close = document.createElement('button')
        close.textContent = '关闭'
        close.setAttribute('style', 'font:inherit;font-size:12px;padding:4px 10px;cursor:pointer')
        close.onclick = () => { try { panel.remove() } catch (e) {} }
        head.appendChild(title); head.appendChild(close); panel.appendChild(head)
        const PAGE = 10
        const sorted = alerts.slice().sort((x,y)=>(y.t||0)-(x.t||0))
        const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE))
        const cgPage = Math.min(globalThis.__cgPage||1, totalPages)
        globalThis.__cgPage = cgPage
        if (!alerts.length) {
          const p = document.createElement('p'); p.textContent = '暂无预警记录。'; panel.appendChild(p)
        } else {
          for (const a of sorted.slice((cgPage-1)*PAGE, cgPage*PAGE)) {
            const row = document.createElement('div')
            row.setAttribute('style', 'border-bottom:0.5px solid var(--dsw-alias-border-l3,#ccc);padding:6px 0')
            const meta = document.createElement('div')
            meta.setAttribute('style', 'color:var(--dsw-alias-label-tertiary,#888)')
            let label = ''
            if (a.cwd) { const p = String(a.cwd).replace(/[\\\/]+$/,''); label = p.substring(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('\/')) + 1) }
            if (!label) label = String(a.session||'').slice(-12)
            meta.textContent = new Date(a.t).toLocaleString() + ' '
            const jump = document.createElement('button')
            jump.textContent = '[' + label + '] 跳转'
            jump.setAttribute('style', 'font:inherit;font-size:12px;padding:0 4px;margin-right:6px;border:none;background:none;color:var(--dsw-alias-state-business-primary,#1677ff);cursor:pointer;text-decoration:underline')
            jump.onclick = () => {
              const sid = String(a.session||'')
              let ok = false
              try { if (openSession && sid) { openSession(sid); ok = true } } catch (e) {}
              if (ok) { try { panel.remove() } catch (e) {} }
              else { jump.textContent = '[跳转失败：会话未加载]'; jump.setAttribute('style', 'color:#d4380d') }
            }
            meta.appendChild(jump)
            const body = document.createElement('div'); body.textContent = a.text
            row.appendChild(meta); row.appendChild(body); panel.appendChild(row)
          }
        }
        if (alerts.length > 10) {
          const pager = document.createElement('div')
          pager.setAttribute('style', 'display:flex;justify-content:space-between;align-items:center;margin-top:10px;padding-top:8px;border-top:0.5px solid var(--dsw-alias-border-l3,#ccc)')
          const prev = document.createElement('button'); prev.textContent = '上一页'
          const next = document.createElement('button'); next.textContent = '下一页'
          prev.setAttribute('style', 'font:inherit;font-size:12px;padding:3px 8px;cursor:pointer')
          next.setAttribute('style', 'font:inherit;font-size:12px;padding:3px 8px;cursor:pointer')
          const info = document.createElement('span'); info.textContent = cgPage + ' / ' + totalPages + ' 页（共 ' + sorted.length + ' 条）'
          info.setAttribute('style', 'color:var(--dsw-alias-label-tertiary,#888)')
          prev.disabled = cgPage <= 1
          next.disabled = cgPage >= totalPages
          prev.onclick = () => { globalThis.__cgPage = cgPage - 1; renderAlertOverlay(alerts, openSession) }
          next.onclick = () => { globalThis.__cgPage = cgPage + 1; renderAlertOverlay(alerts, openSession) }
          pager.appendChild(prev); pager.appendChild(info); pager.appendChild(next)
          panel.appendChild(pager)
        }
        if (document.body) { document.body.appendChild(backdrop); document.body.appendChild(panel) }
      } catch (e) { try { console.error('[cache-guard] overlay error', e) } catch (_) {} }
    }

    function HeaderActions(props) {
      const sessionId = props?.sessionId
      const [enabled, setEnabled] = useState(true)
      const [busy, setBusy] = useState(false)
      const [report, setReport] = useState(null)
      const [minutes, setMinutes] = useState(60)
      const [alerts, setAlerts] = useState([])
      const [unread, setUnread] = useState(0)
      useEffect(() => {
        (async()=>{
          const r = await api('alertHistory')
          const items = Array.isArray(r.alerts) ? r.alerts.slice().reverse() : []
          setAlerts(items)
          setUnread(items.length ? 1 : 0)
        })()
      }, [])
      useEffect(() => { if (sessionId) api('getSessionEnabled',{sessionId}).then(r => setEnabled(r.enabled!==false)) }, [sessionId])
      async function toggle() {
        if (!sessionId || busy) return
        setBusy(true)
        const next = !enabled
        const r = await api('setSessionEnabled',{sessionId, enabled:next})
        if (r.ok !== false) setEnabled(next)
        setBusy(false)
      }
      async function inspect() {
        if (!sessionId || busy) return
        setBusy(true); setReport(null)
        const r = await api('inspectSession',{sessionId, minutes})
        setBusy(false)
        if (r.ok) {
          setReport({ file:r.file, analysis:r.analysis })
        }
        else setReport({ error:r.error||'检验失败' })
      }
      const sel = { font:'inherit', fontSize:'12px', padding:'4px 6px', borderRadius:'6px', border:'0.5px solid var(--dsw-alias-border-l3)', background:'var(--dsw-alias-bg-layer-1)', color:'var(--dsw-alias-label-primary)' }
      return h('div',{style:{display:'flex',flexDirection:'column',gap:'6px'}},
        h('div',{style:{display:'flex',alignItems:'center',gap:'8px'}},
        h('button',{type:'button',style:{...btn,opacity:busy?0.6:1},disabled:busy,title:'本会话缓存预警开关',onClick:toggle}, enabled ? '🛡 预警开' : '预警关'),
        h('select',{style:sel,value:minutes,disabled:busy,title:'检验分析的时间范围',onChange:e=>setMinutes(Number(e.target.value))},
          h('option',{value:15},'近15分'), h('option',{value:60},'近1小时'), h('option',{value:360},'近6小时'), h('option',{value:1440},'近1天'), h('option',{value:0},'全部')),
        h('button',{type:'button',style:{...btn,opacity:busy?0.6:1},disabled:busy,title:'手动检验并生成报告',onClick:inspect}, busy?'检验中…':'🔍 检验'),
        h('button',{type:'button',style:{...btn,position:'relative',padding:'4px 8px'},title:'缓存预警记录',onClick:async()=>{setUnread(0);const r=await api('alertHistory');const items=Array.isArray(r.alerts)?r.alerts.slice().reverse():[];setAlerts(items);renderAlertOverlay(items, (sid)=>{ const uw = globalThis.__cgUIWorkspace; if (uw && typeof uw.openSession === 'function') uw.openSession(sid) })}}, '🔔'),
        unread > 0 ? h('span',{style:{position:'absolute',top:'-6px',right:'-6px',minWidth:'16px',height:'16px',padding:'0 3px',borderRadius:'8px',background:'#d4380d',color:'#fff',fontSize:'11px',lineHeight:'16px',textAlign:'center'}}, String(unread)) : null,
      ),
      report ? h('div',{style:{display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap',marginTop:'6px'}},
        report.error
          ? h('span',{style:{...hint,color:'#d4380d'}}, report.error)
          : h(React.Fragment,null,
              h('span',{style:{...hint,userSelect:'text',wordBreak:'break-all',fontFamily:'ui-monospace,Consolas,monospace'},title:report.analysis||''}, '报告: '+report.file),
              h('button',{type:'button',style:btn,onClick:async()=>{ const r2=await api('openReportDir'); if(!r2.ok) console.warn('open dir failed') }}, '📂 打开目录')
            )
      ) : null
      )
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        try { globalThis.__cgUIWorkspace = ctx.uiWorkspace } catch (e) {}
        // Poll host for queued cache-guard alerts and show them as a transient
        // browser toast. This keeps warnings visible to the user WITHOUT ever
        // writing them into the conversation / model context.
        function showToast(text) {
          try {
            if (typeof document === 'undefined') return
            const old = document.getElementById('cache-guard-toast')
            if (old) old.remove()
            const el = document.createElement('div')
            el.id = 'cache-guard-toast'
            el.setAttribute('role', 'status')
            el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:10000;max-width:420px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l3,#ccc);box-shadow:0 4px 18px rgba(0,0,0,.18);font-size:13px;line-height:19px;white-space:pre-wrap'
            el.textContent = text
            document.body && document.body.appendChild(el)
            setTimeout(() => { try { el.remove() } catch (e) {} }, 12000)
          } catch (e) {}
        }
        try {
          if (globalThis.__cgPollTimer) { try { clearInterval(globalThis.__cgPollTimer) } catch (e) {} }
          const poll = async () => {
            try {
              const r = await fetch('/api/cache-guard/pendingAlerts', { headers:{ 'cache-control':'no-cache' } })
              if (!r.ok) return
              const raw = await r.text()
              if (raw && raw.trim()) {
                const data = JSON.parse(raw)
                if (data && Array.isArray(data.alerts)) for (const a of data.alerts) if (a && Array.isArray(a.texts)) for (const t of a.texts) showToast(t)
              }
            } catch (e) {}
          }
          globalThis.__cgPollTimer = setInterval(poll, 3000)
          try { ctx.effect(() => () => { try { clearInterval(globalThis.__cgPollTimer) } catch (e) {} }, 'cache-guard: poll') } catch (e) {}
          poll()
        } catch (e) {}
        // 会话顶部入口必须立即注册，不能等 configForms（服务晚到会让整个入口消失）。
        try {
          ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
            { name:'conversation.session.header.actions', id:'cache-guard', order:30 },
            HeaderActions,
          ))
        } catch (e) {}
        ctx.inject(['configForms'], (scoped) => {
          const forms = scoped.configForms
          if (forms && typeof forms.get === 'function') { formsService = forms; currentNs() }
          try {
            scoped.slots.inject('plugins.bundle.config', () => scoped.slots.register(
              { name:'plugins.bundle.config', key:'dsh-cache-guard-xq', inject:()=>{ currentNs(); return { hooks:{ form: currentForm() } } } },
              GuardSettings,
            ))
          } catch (e) {}
        })
      },
    }
  },
})
