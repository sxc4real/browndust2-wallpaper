import { createApp } from 'vue'
import './styles.css'
import './themes/shoujo.css'
import './themes/cyberpunk.css'
import './themes/solarpunk.css'

// 运行时错误上报（排障用）：转发到后端 /api/log，同时显示在页面顶部
const API_BASE = import.meta.env.VITE_API_BASE || 'http://127.0.0.1:8860'
function reportError(label, msg, stack) {
  const text = `${label}: ${msg}\n${stack || ''}`
  try {
    fetch(`${API_BASE}/api/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: label, message: String(msg).slice(0, 300), stack: String(stack || '').slice(0, 600) }),
    }).catch(() => {})
  } catch (e) { /* 后端不可用时忽略 */ }
  const div = document.createElement('div')
  div.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#7a1f1f;color:#fff;font:12px/1.5 monospace;padding:8px 12px;white-space:pre-wrap'
  div.textContent = text
  document.body.appendChild(div)
}
window.addEventListener('error', (e) => reportError('JS错误', e.message, `${e.filename}:${e.lineno}:${e.colno}`))
window.addEventListener('unhandledrejection', (e) => reportError('Promise错误', e.reason && e.reason.message ? e.reason.message : e.reason))

async function migrateLegacyStorage() {
  try {
    if (localStorage.getItem('__migrated_5173') === '1') return
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 800)
    const res = await fetch(`${API_BASE}/api/legacy-localstorage`, { signal: ctl.signal })
    clearTimeout(timer)
    if (!res.ok) return
    const payload = await res.json()
    const items = (payload && payload.items) || {}
    for (const [k, v] of Object.entries(items)) {
      const cur = localStorage.getItem(k)
      if (cur === null || ((k.endsWith('_skin_favs') || k.includes('_wp_presets_')) && (cur === '[]' || !cur) && v && v !== '[]')) {
        localStorage.setItem(k, String(v))
      }
    }
    localStorage.setItem('__migrated_5173', '1')
  } catch (e) { /* 离线/旧后端忽略，下次再试 */ }
}

async function bootstrap() {
  await migrateLegacyStorage()
  const [{ default: App }, { default: router }, { initTheme }] = await Promise.all([
    import('./App.vue'),
    import('./router'),
    import('./utils/theme'),
  ])
  createApp(App).use(router).mount('#app')
  initTheme()
}
bootstrap()
