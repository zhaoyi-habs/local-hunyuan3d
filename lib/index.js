// local-hunyuan3d — dsh-go 原生「3D混元」插件 (v0.2.0)
// 两种后端：
//   1) 免费 Space（默认，零账号/零密钥）：文字 -> Pollinations 参考图 -> HuggingFace
//      tencent/Hunyuan3D-2 的 /shape_generation，输出 GLB 白模。走 lib/gen_space.py (gradio_client)。
//   2) 腾讯云 混元生3D（极速版 ai3d，需 SecretId/SecretKey，可出 PBR）。
// 产物落到 /sdcard/Download/DSH-Go/3d/。
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { createHash, createHmac } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const execFileP = promisify(execFile)

export const name = 'local-hunyuan3d'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CONF_DIR = path.join(DSH_HOME, 'dsh-go', 'hunyuan3d')
const CONF_FILE = path.join(CONF_DIR, 'config.json')
const OUT_DIR = '/sdcard/Download/DSH-Go/3d'
const TMP_DIR = path.join(CONF_DIR, 'tmp')
const HELPER = fileURLToPath(new URL('./gen_space.py', import.meta.url))

// ── 模块级状态 ─────────────────────────────────────────────
const state = {
  backend: 'space', // space | tencent
  jobId: null,
  status: 'IDLE', // IDLE | WAIT | RUN | DONE | FAIL
  error: '',
  progress: 0,
  downloading: false,
  files: [],
  previews: [],
  note: '写描述后点「开始生成」',
}

const emitters = new Set()
let timer = null

function statusLabel() {
  switch (state.status) {
    case 'WAIT': return '排队中…'
    case 'RUN': return '生成中…'
    case 'DONE': return '已完成'
    case 'FAIL': return '生成失败'
    default: return '就绪'
  }
}
function fmtSize(n) {
  if (!n) return '0B'
  if (n < 1024) return n + 'B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB'
  return (n / 1024 / 1024).toFixed(1) + 'MB'
}

function snapshot(includeForm) {
  const s = {
    credStatus: '未配置',
    outDir: OUT_DIR,
    progress: state.progress,
    statusLabel: statusLabel(),
    statusCaption: state.note,
    gallery: state.previews,
    fileItems: state.files.map((f) => ({
      title: f.name,
      subtitle: `${fmtSize(f.size)} · ${new Date(f.mtime).toLocaleString('zh-CN', { hour12: false })}`,
      icon: 'file',
    })),
  }
  if (includeForm) {
    s.backend = state.backend
    s.prompt = ''
    s.format = 'GLB'
    s.pbr = false
    s.region = 'ap-guangzhou'
    s.secretId = ''
    s.secretKey = ''
  }
  return s
}

function broadcast() {
  const snap = snapshot(false)
  for (const e of emitters) { try { e(snap) } catch { /* ignore */ } }
}
function ensureTimer() { if (!timer) timer = setInterval(() => { tick().catch(() => {}) }, 2500) }
function stopIfIdle() { if (emitters.size === 0 && timer) { clearInterval(timer); timer = null } }

// ── 凭证（腾讯云）────────────────────────────────────────
async function loadConf() {
  try {
    const j = JSON.parse(await readFile(CONF_FILE, 'utf8'))
    return { secretId: String(j.secretId || ''), secretKey: String(j.secretKey || ''), region: String(j.region || 'ap-guangzhou') }
  } catch { return { secretId: '', secretKey: '', region: 'ap-guangzhou' } }
}
async function saveConf(secretId, secretKey, region) {
  await mkdir(CONF_DIR, { recursive: true, mode: 0o700 })
  await writeFile(CONF_FILE, JSON.stringify({ secretId, secretKey, region: region || 'ap-guangzhou' }), { mode: 0o600 })
}

// ── 腾讯云 TC3 签名 ────────────────────────────────────
function sha256hex(s) { return createHash('sha256').update(s, 'utf8').digest('hex') }
function hmac(key, s) { return createHmac('sha256', key).update(s, 'utf8').digest() }
async function tc3Call({ host, service, action, version, region, payload }) {
  const conf = await loadConf()
  if (!conf.secretId || !conf.secretKey) throw new Error('NO_CRED')
  const body = JSON.stringify(payload || {})
  const timestamp = Math.floor(Date.now() / 1000)
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\n`
  const signedHeaders = 'content-type;host'
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(body)].join('\n')
  const scope = `${date}/${service}/tc3_request`
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256hex(canonicalRequest)].join('\n')
  const kDate = hmac('TC3' + conf.secretKey, date)
  const kService = hmac(kDate, service)
  const kSigning = hmac(kService, 'tc3_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  const authorization = `TC3-HMAC-SHA256 Credential=${conf.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  const res = await fetch('https://' + host, {
    method: 'POST',
    headers: { 'Authorization': authorization, 'Content-Type': contentType, 'Host': host, 'X-TC-Action': action, 'X-TC-Timestamp': String(timestamp), 'X-TC-Version': version, 'X-TC-Region': region },
    body,
  })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { throw new Error('响应解析失败：' + text.slice(0, 120)) }
  const r = json.Response || {}
  if (r.Error) throw new Error(`${r.Error.Code}: ${r.Error.Message}`)
  return r
}
async function submitTencent(prompt, format, pbr) {
  const conf = await loadConf()
  return tc3Call({ host: 'ai3d.tencentcloudapi.com', service: 'ai3d', action: 'SubmitHunyuanTo3DRapidJob', version: '2025-05-13', region: conf.region || 'ap-guangzhou',
    payload: { Prompt: prompt.slice(0, 200), ResultFormat: format === 'OBJ' ? 'OBJ' : 'GLB', EnablePBR: !!pbr } })
}
async function queryTencent(jobId) {
  const conf = await loadConf()
  return tc3Call({ host: 'ai3d.tencentcloudapi.com', service: 'ai3d', action: 'QueryHunyuanTo3DRapidJob', version: '2025-05-13', region: conf.region || 'ap-guangzhou', payload: { JobId: jobId } })
}

// ── 下载 / 解包 / 扫描 (腾讯云)───────────────────────────
async function downloadTo(url, dest) {
  const res = await fetch(url)
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status)
  const buf = Buffer.from(await res.arrayBuffer())
  await writeFile(dest, buf)
  return buf.length
}
async function unzipInto(zip, outDir) {
  try { await execFileP('unzip', ['-o', '-q', zip, '-d', outDir], { timeout: 60000 }) }
  catch { const base = path.basename(zip).replace(/\.zip$/i, ''); await execFileP('cp', [zip, path.join(outDir, base)]) }
}
async function scanOut() {
  try {
    const names = await readdir(OUT_DIR)
    const out = []
    for (const n of names) {
      if (n.startsWith('.')) continue
      try {
        const st = await stat(path.join(OUT_DIR, n))
        if (st.isFile() && /\.(glb|obj|mtl|stl|fbx|usdz|png|jpg|jpeg)$/i.test(n)) out.push({ name: n, size: st.size, mtime: st.mtimeMs })
      } catch { /* skip */ }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    state.files = out
  } catch { state.files = [] }
}

async function handleTencentDone(files3d) {
  await mkdir(OUT_DIR, { recursive: true }); await mkdir(TMP_DIR, { recursive: true })
  const previews = []
  for (const f of files3d) {
    const type = String(f.Type || 'OBJ'); const url = String(f.Url || '')
    if (url) {
      const stamp = Date.now(); const tmp = path.join(TMP_DIR, `hy3d_${stamp}_${Math.floor(Math.random() * 1000)}.zip`)
      try {
        await downloadTo(url, tmp); await unzipInto(tmp, OUT_DIR)
        if (!/\.zip($|\?)/i.test(url)) await execFileP('cp', [tmp, path.join(OUT_DIR, `model_${stamp}.${type.toLowerCase()}`)]).catch(() => {})
      } catch (e) { state.note = '下载解包出错：' + String(e.message || e) }
    }
    if (f.PreviewImageUrl) {
      try {
        const res = await fetch(String(f.PreviewImageUrl))
        if (res.ok) { const buf = Buffer.from(await res.arrayBuffer()); if (buf.length <= 60000) { const mime = /\.png($|\?)/i.test(String(f.PreviewImageUrl)) ? 'image/png' : 'image/jpeg'; previews.push({ src: `data:${mime};base64,${buf.toString('base64')}`, alt: '预览' }) } }
      } catch { /* ignore */ }
    }
  }
  state.previews = previews; await scanOut(); state.note = '模型已保存到 ' + OUT_DIR
}

async function tick() {
  if (!state.jobId || state.downloading) return
  if (state.status === 'DONE' || state.status === 'FAIL') return
  try {
    const r = await queryTencent(state.jobId)
    const st = String(r.Status || '')
    if (st === 'WAIT') { state.status = 'WAIT'; state.progress = Math.max(state.progress, 0.1); state.note = '排队中…'; broadcast() }
    else if (st === 'RUN') { state.status = 'RUN'; state.progress = Math.min(0.9, state.progress + 0.12); state.note = '正在生成 3D…'; broadcast() }
    else if (st === 'FAIL') { state.status = 'FAIL'; state.error = r.ErrorMessage || '任务失败'; state.note = '失败：' + state.error; state.progress = 0; state.jobId = null; broadcast() }
    else if (st === 'DONE') {
      state.downloading = true; state.status = 'RUN'; state.progress = 0.95; state.note = '下载模型…'; broadcast()
      await handleTencentDone(r.ResultFile3Ds || [])
      state.downloading = false; state.status = 'DONE'; state.progress = 1; state.jobId = null; broadcast()
    }
  } catch (e) { state.note = '查询出错：' + String(e.message || e); broadcast() }
}

// ── 免费 Space 生成（spawn python 助手）──────────────────
function startSpaceGeneration(prompt) {
  state.status = 'RUN'; state.progress = 0.15; state.previews = []; state.jobId = null
  state.note = '免费Space生成中（文字→参考图→3D，约 10–90 秒）…'
  broadcast()
  const nm = 'space_' + Date.now()
  const child = execFile('python3', [HELPER, '--prompt', prompt, '--outdir', OUT_DIR, '--name', nm],
    { timeout: 600000, maxBuffer: 20 * 1024 * 1024, env: process.env },
    async (err, stdout, stderr) => {
      if (err && !stdout) {
        state.status = 'FAIL'
        state.note = 'Space失败：' + String((stderr || err.message || '')).split('\n').filter(Boolean).slice(-1)[0].slice(0, 160)
        broadcast(); return
      }
      let j = null
      try {
        const lines = String(stdout || '').trim().split('\n').filter((l) => l.trim().startsWith('{'))
        j = JSON.parse(lines.pop())
      } catch { /* ignore */ }
      if (j && j.ok) {
        state.status = 'DONE'; state.progress = 1
        state.note = `已生成 ${path.basename(j.file)}` + (j.faces ? `（约${Math.round(j.faces / 1000)}k面）` : '')
        try { const b = await readFile(j.preview); if (b.length <= 60000) state.previews = [{ src: 'data:image/jpeg;base64,' + b.toString('base64'), alt: '参考图' }] } catch { /* ignore */ }
        await scanOut()
      } else {
        state.status = 'FAIL'
        state.note = 'Space失败：' + String((j && j.error) || (stderr || '').slice(-160) || '未知错误').slice(0, 160)
      }
      broadcast()
    })
  child.on('error', (e) => { state.status = 'FAIL'; state.note = 'Space启动失败：' + String(e.message).slice(0, 120); broadcast() })
}

// ── 插件入口 ──────────────────────────────────────────
export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('hy3d', {
      view: (scope, caps) => ({
        v: 2, type: 'stack', accent: 'teal', title: '3D混元工坊',
        children: [
          { type: 'keyValue', items: [
            { label: '后端', value: { $: 'data.backend' } },
            { label: '腾讯云密钥', value: { $: 'data.credStatus' } },
            { label: '输出目录', value: { $: 'data.outDir' } },
          ] },
          { type: 'segmented', label: '生成后端', options: [
            { label: '免费Space', value: 'space' },
            { label: '腾讯云', value: 'tencent' },
          ], bind: 'data.backend' },
          { type: 'callout', text: '免费Space：不用账号/密钥，文字→参考图→3D白模GLB；腾讯云：需密钥，可出PBR材质。', tone: 'info' },
          { type: 'collapsible', label: '腾讯云密钥设置（可选）', children: [
            { type: 'textField', label: 'SecretId', bind: 'data.secretId', placeholder: 'AKID...' },
            { type: 'textField', label: 'SecretKey', bind: 'data.secretKey', placeholder: '填写后点保存' },
            { type: 'textField', label: '地域 Region', bind: 'data.region', placeholder: 'ap-guangzhou' },
            { type: 'form', submit: 'save-creds', submitLabel: '保存密钥', children: [] },
          ] },
          { type: 'divider' },
          { type: 'textField', label: '模型描述', bind: 'data.prompt', placeholder: '例如：低多边形像素风太空炮塔摆件', multiline: true, required: true },
          { type: 'segmented', label: '格式（腾讯云生效）', options: [ { label: 'GLB', value: 'GLB' }, { label: 'OBJ', value: 'OBJ' } ], bind: 'data.format' },
          { type: 'toggle', label: 'PBR 材质（腾讯云）', bind: 'data.pbr' },
          { type: 'form', submit: 'do-generate', submitLabel: '开始生成', children: [] },
          { type: 'divider' },
          { type: 'progress', value: { $: 'data.progress' }, max: 1, label: { $: 'data.statusLabel' }, caption: { $: 'data.statusCaption' } },
          { type: 'gallery', items: { $: 'data.gallery' }, columns: 3 },
          { type: 'list', items: { $: 'data.fileItems' } },
          { type: 'actions', items: [
            { label: '刷新', action: 'refresh', icon: 'refresh', style: 'plain' },
            { label: '装饰游戏', action: 'decorate', icon: 'puzzle', style: 'primary' },
          ] },
        ],
      }),

      data: (scope, emit, caps) => {
        emitters.add(emit); ensureTimer()
        ;(async () => {
          const conf = await loadConf()
          const snap = snapshot(true)
          snap.credStatus = conf.secretId ? `已配置 ${conf.secretId.slice(0, 4)}****` : '未配置'
          snap.region = conf.region
          try { emit(snap) } catch { /* ignore */ }
          await scanOut()
          try { emit(snapshot(false)) } catch { /* ignore */ }
        })()
        return () => { emitters.delete(emit); stopIfIdle() }
      },

      actions: {
        'save-creds': (scope, event) => {
          const v = event.value || {}
          const secretId = String(v.secretId || '').trim()
          const secretKey = String(v.secretKey || '').trim()
          const region = String(v.region || 'ap-guangzhou').trim() || 'ap-guangzhou'
          if (!secretId || !secretKey) return { toast: 'SecretId / SecretKey 都要填' }
          return { pending: { label: '保存中', timeoutMs: 15000 }, result: async () => {
            await saveConf(secretId, secretKey, region); broadcast()
            return { patch: { credStatus: `已配置 ${secretId.slice(0, 4)}****`, secretId: '', secretKey: '' }, toast: '密钥已保存' }
          } }
        },

        'do-generate': (scope, event) => {
          const v = event.value || {}
          const backend = String(v.backend || 'space')
          const prompt = String(v.prompt || '').trim()
          if (!prompt) return { toast: '请先写模型描述' }

          if (backend === 'tencent') {
            const format = String(v.format || 'GLB'); const pbr = !!v.pbr
            return { pending: { label: '提交中', timeoutMs: 30000 }, result: async () => {
              const conf = await loadConf()
              if (!conf.secretId || !conf.secretKey) return { toast: '腾讯云要先填密钥；或用免费Space后端' }
              try {
                const r = await submitTencent(prompt, format, pbr)
                const jobId = String(r.JobId || '')
                if (!jobId) return { toast: '提交失败：没有任务号' }
                state.backend = 'tencent'; state.jobId = jobId; state.status = 'WAIT'; state.progress = 0.05; state.previews = []; state.note = '已提交 ' + jobId
                ensureTimer(); broadcast()
                return { patch: { progress: 0.05, statusLabel: '排队中…', statusCaption: state.note, gallery: [] }, toast: '已提交到腾讯云，生成中…' }
              } catch (e) {
                const human = String(e.message || e) === 'NO_CRED' ? '还没有配置密钥' : String(e.message || e)
                state.note = '提交失败：' + human; broadcast()
                return { patch: { statusCaption: state.note }, toast: '提交失败' }
              }
            } }
          }

          // backend === space
          return { pending: { label: '提交中', timeoutMs: 20000 }, result: async () => {
            state.backend = 'space'
            startSpaceGeneration(prompt)
            return { patch: { progress: 0.15, statusLabel: '生成中…', statusCaption: state.note, gallery: [] }, toast: '已提交到免费Space，生成中…' }
          } }
        },

        refresh: (scope) => ({ pending: { label: '刷新中', timeoutMs: 20000 }, result: async () => {
          if (state.jobId) { try { await tick() } catch { /* ignore */ } }
          await scanOut(); broadcast(); return { toast: '已刷新' }
        } }),

        decorate: (scope) => {
          const top = state.files.slice(0, 3).map((f) => f.name)
          const list = top.length ? top.join('、') : '（还没有生成的模型）'
          return {
            insert: `@3D混元 用刚生成的 3D 模型装饰 VECTOR // BREACH（com.vectorbreach.game，WebView + WASM 游戏）：模型：${list}；放在 ${OUT_DIR}。请把模型接入游戏 assets（assets/kenney），重打包 base.apk 并真机验证，先给我方案再动手。`,
            toast: '已把装饰请求放进输入框，发送即可',
          }
        },
      },
    })
  })
}
