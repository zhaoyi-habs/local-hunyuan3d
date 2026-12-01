// local-hunyuan3d — dsh-go 原生「3D混元」插件
// 调用腾讯云 混元生3D（极速版 ai3d / 专业版 hunyuan）生成 3D 模型，
// 下载到 /sdcard/Download/DSH-Go/3d/，供后续装饰游戏（VECTOR // BREACH）使用。
// 密钥保存在本地文件，不进视图 / 清单 / 代码。
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { createHash, createHmac } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'

const execFileP = promisify(execFile)

export const name = 'local-hunyuan3d'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CONF_DIR = path.join(DSH_HOME, 'dsh-go', 'hunyuan3d')
const CONF_FILE = path.join(CONF_DIR, 'config.json')
const OUT_DIR = '/sdcard/Download/DSH-Go/3d'
const TMP_DIR = path.join(CONF_DIR, 'tmp')

// ── 模块级状态（在引擎进程内跨调用保留） ───────────────────────
const state = {
  jobId: null,
  status: 'IDLE', // IDLE | WAIT | RUN | DONE | FAIL
  error: '',
  progress: 0,
  lastPrompt: '',
  downloading: false,
  files: [], // [{ name, size, mtime }]
  previews: [], // [{ src(datauri), alt }]
  note: '输入描述后点「开始生成」',
}

const emitters = new Set()
let timer = null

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
    s.prompt = ''
    s.format = 'GLB'
    s.pbr = false
    s.region = 'ap-guangzhou'
    s.secretId = ''
    s.secretKey = ''
  }
  return s
}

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

function broadcast() {
  const snap = snapshot(false)
  for (const e of emitters) {
    try { e(snap) } catch { /* 忽略单个面板错误 */ }
  }
}

function ensureTimer() {
  if (timer) return
  timer = setInterval(() => { tick().catch(() => {}) }, 2500)
}
function stopIfIdle() {
  if (emitters.size === 0 && timer) { clearInterval(timer); timer = null }
}

// ── 凭证 ───────────────────────────────────────────────────
async function loadConf() {
  try {
    const j = JSON.parse(await readFile(CONF_FILE, 'utf8'))
    return {
      secretId: String(j.secretId || ''),
      secretKey: String(j.secretKey || ''),
      region: String(j.region || 'ap-guangzhou'),
    }
  } catch {
    return { secretId: '', secretKey: '', region: 'ap-guangzhou' }
  }
}
async function saveConf(secretId, secretKey, region) {
  await mkdir(CONF_DIR, { recursive: true, mode: 0o700 })
  await writeFile(CONF_FILE, JSON.stringify({ secretId, secretKey, region: region || 'ap-guangzhou' }), { mode: 0o600 })
}

// ── 腾讯云 TC3-HMAC-SHA256 签名 ─────────────────────────────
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
    headers: {
      'Authorization': authorization,
      'Content-Type': contentType,
      'Host': host,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': version,
      'X-TC-Region': region,
    },
    body,
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { throw new Error('响应解析失败：' + text.slice(0, 120)) }
  const r = json.Response || {}
  if (r.Error) throw new Error(`${r.Error.Code}: ${r.Error.Message}`)
  return r
}

// ── 生成任务：提交 / 查询 ───────────────────────────────────
async function submitJob(prompt, format, pbr) {
  const conf = await loadConf()
  return tc3Call({
    host: 'ai3d.tencentcloudapi.com',
    service: 'ai3d',
    action: 'SubmitHunyuanTo3DRapidJob',
    version: '2025-05-13',
    region: conf.region || 'ap-guangzhou',
    payload: {
      Prompt: prompt.slice(0, 200),
      ResultFormat: format === 'OBJ' ? 'OBJ' : 'GLB',
      EnablePBR: !!pbr,
    },
  })
}

async function queryJob(jobId) {
  const conf = await loadConf()
  return tc3Call({
    host: 'ai3d.tencentcloudapi.com',
    service: 'ai3d',
    action: 'QueryHunyuanTo3DRapidJob',
    version: '2025-05-13',
    region: conf.region || 'ap-guangzhou',
    payload: { JobId: jobId },
  })
}

// ── 下载 / 解包 / 扫描 ─────────────────────────────────────
async function downloadTo(url, dest) {
  const res = await fetch(url)
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status)
  const buf = Buffer.from(await res.arrayBuffer())
  await writeFile(dest, buf)
  return buf.length
}

async function unzipInto(zip, outDir) {
  try {
    await execFileP('unzip', ['-o', '-q', zip, '-d', outDir], { timeout: 60000 })
  } catch (e) {
    // 不是 zip 或 unzip 不可用：直接把文件当模型保留
    const base = path.basename(zip).replace(/\.zip$/i, '')
    await execFileP('cp', [zip, path.join(outDir, base)])
  }
}

async function scanOut() {
  try {
    const names = await readdir(OUT_DIR)
    const out = []
    for (const n of names) {
      if (n.startsWith('.')) continue
      try {
        const st = await stat(path.join(OUT_DIR, n))
        if (st.isFile() && /\.(glb|obj|mtl|stl|fbx|usdz|png|jpg|jpeg)$/i.test(n)) {
          out.push({ name: n, size: st.size, mtime: st.mtimeMs })
        }
      } catch { /* skip */ }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    state.files = out
  } catch {
    state.files = []
  }
}

async function tick() {
  if (!state.jobId || state.downloading) return
  if (state.status === 'DONE' || state.status === 'FAIL') return
  try {
    const r = await queryJob(state.jobId)
    const st = String(r.Status || '')
    if (st === 'WAIT') { state.status = 'WAIT'; state.progress = Math.max(state.progress, 0.1); state.note = '排队中，前面还有任务…'; broadcast() }
    else if (st === 'RUN') { state.status = 'RUN'; state.progress = Math.min(0.9, state.progress + 0.12); state.note = '正在生成 3D 模型…'; broadcast() }
    else if (st === 'FAIL') { state.status = 'FAIL'; state.error = r.ErrorMessage || '任务失败'; state.note = '失败：' + state.error; state.progress = 0; state.jobId = null; broadcast() }
    else if (st === 'DONE') {
      state.downloading = true
      state.status = 'RUN'
      state.progress = 0.95
      state.note = '下载模型…'
      broadcast()
      await handleDone(r.ResultFile3Ds || [])
      state.downloading = false
      state.status = 'DONE'
      state.progress = 1
      state.jobId = null
      broadcast()
    }
  } catch (e) {
    state.note = '查询出错：' + String(e.message || e)
    broadcast()
  }
}

async function handleDone(files3d) {
  await mkdir(OUT_DIR, { recursive: true })
  await mkdir(TMP_DIR, { recursive: true })
  const previews = []
  for (const f of files3d) {
    const type = String(f.Type || 'OBJ')
    const url = String(f.Url || '')
    if (url) {
      const stamp = Date.now()
      const tmp = path.join(TMP_DIR, `hy3d_${stamp}_${Math.floor(Math.random() * 1000)}.zip`)
      try {
        await downloadTo(url, tmp)
        await unzipInto(tmp, OUT_DIR)
        // 若 url 本身不是 zip 而是单文件模型，保留一份带类型名的副本
        if (!/\.zip($|\?)/i.test(url)) {
          const ext = type.toLowerCase()
          await execFileP('cp', [tmp, path.join(OUT_DIR, `model_${stamp}.${ext}`)]).catch(() => {})
        }
      } catch (e) {
        state.note = '下载解包出错：' + String(e.message || e)
      }
    }
    // 预览图：尽量内联为 data URI（>64KiB 就不内联）
    if (f.PreviewImageUrl) {
      try {
        const res = await fetch(String(f.PreviewImageUrl))
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length <= 60000) {
            const mime = /\.png($|\?)/i.test(String(f.PreviewImageUrl)) ? 'image/png' : 'image/jpeg'
            previews.push({ src: `data:${mime};base64,${buf.toString('base64')}`, alt: '预览' })
          }
        }
      } catch { /* 预览失败不影响主流程 */ }
    }
  }
  state.previews = previews
  await scanOut()
  state.note = '模型已保存到 ' + OUT_DIR
}

// ── 插件入口 ───────────────────────────────────────────────
export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('hy3d', {
      view: (scope, caps) => ({
        v: 2,
        type: 'stack',
        accent: 'teal',
        title: '3D混元工坊',
        children: [
          {
            type: 'keyValue',
            items: [
              { label: '账号密钥', value: { $: 'data.credStatus' } },
              { label: '输出目录', value: { $: 'data.outDir' } },
            ],
          },
          {
            type: 'collapsible',
            label: '密钥设置（腾讯云 API）',
            children: [
              { type: 'textField', label: 'SecretId', bind: 'data.secretId', placeholder: 'AKID...' },
              { type: 'textField', label: 'SecretKey', bind: 'data.secretKey', placeholder: '填写后点保存' },
              { type: 'textField', label: '地域 Region', bind: 'data.region', placeholder: 'ap-guangzhou' },
              { type: 'form', submit: 'save-creds', submitLabel: '保存密钥', children: [] },
            ],
          },
          { type: 'divider' },
          { type: 'text', text: '生成 3D 模型（混元生3D · 极速版）', style: { weight: 'bold' } },
          {
            type: 'textField',
            label: '模型描述',
            bind: 'data.prompt',
            placeholder: '例如：低多边形像素风太空炮塔摆件，金属质感',
            multiline: true,
            required: true,
          },
          {
            type: 'segmented',
            label: '格式',
            options: [
              { label: 'GLB', value: 'GLB' },
              { label: 'OBJ', value: 'OBJ' },
            ],
            bind: 'data.format',
          },
          { type: 'toggle', label: 'PBR 材质', bind: 'data.pbr' },
          { type: 'form', submit: 'do-generate', submitLabel: '开始生成', children: [] },
          { type: 'divider' },
          {
            type: 'progress',
            value: { $: 'data.progress' },
            max: 1,
            label: { $: 'data.statusLabel' },
            caption: { $: 'data.statusCaption' },
          },
          { type: 'gallery', items: { $: 'data.gallery' }, columns: 3 },
          { type: 'list', items: { $: 'data.fileItems' } },
          {
            type: 'actions',
            items: [
              { label: '刷新', action: 'refresh', icon: 'refresh', style: 'plain' },
              { label: '装饰游戏', action: 'decorate', icon: 'puzzle', style: 'primary' },
            ],
          },
        ],
      }),

      data: (scope, emit, caps) => {
        emitters.add(emit)
        ensureTimer()
        ;(async () => {
          const conf = await loadConf()
          const snap = snapshot(true)
          snap.credStatus = conf.secretId ? `已配置 ${conf.secretId.slice(0, 4)}****` : '未配置'
          snap.region = conf.region
          try { emit(snap) } catch { /* 面板可能已关闭 */ }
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
          return {
            pending: { label: '保存中', timeoutMs: 15000 },
            result: async () => {
              await saveConf(secretId, secretKey, region)
              broadcast()
              return { patch: { credStatus: `已配置 ${secretId.slice(0, 4)}****`, secretId: '', secretKey: '' }, toast: '密钥已保存' }
            },
          }
        },

        'do-generate': (scope, event) => {
          const v = event.value || {}
          const prompt = String(v.prompt || '').trim()
          const format = String(v.format || 'GLB')
          const pbr = !!v.pbr
          if (!prompt) return { toast: '请先写模型描述' }
          return {
            pending: { label: '提交中', timeoutMs: 30000 },
            result: async () => {
              const conf = await loadConf()
              if (!conf.secretId || !conf.secretKey) {
                return { toast: '请先在「密钥设置」里填腾讯云密钥' }
              }
              try {
                const r = await submitJob(prompt, format, pbr)
                const jobId = String(r.JobId || '')
                if (!jobId) return { toast: '提交失败：没有返回任务号' }
                state.jobId = jobId
                state.status = 'WAIT'
                state.progress = 0.05
                state.lastPrompt = prompt
                state.previews = []
                state.note = '已提交任务 ' + jobId
                ensureTimer()
                broadcast()
                return { patch: { progress: 0.05, statusLabel: '排队中…', statusCaption: state.note, gallery: [] }, toast: '已提交，自动生成中…' }
              } catch (e) {
                const msg = String(e.message || e)
                const human = msg === 'NO_CRED' ? '还没有配置密钥' : msg
                state.note = '提交失败：' + human
                broadcast()
                return { patch: { statusCaption: state.note }, toast: '提交失败' }
              }
            },
          }
        },

        refresh: (scope) => {
          return {
            pending: { label: '刷新中', timeoutMs: 20000 },
            result: async () => {
              if (state.jobId) { try { await tick() } catch { /* ignore */ } }
              await scanOut()
              broadcast()
              return { toast: '已刷新' }
            },
          }
        },

        decorate: (scope) => {
          // 把结果交给 AI（本会话）去做游戏内装饰：插入请求，不自动发送
          const top = state.files.slice(0, 3).map((f) => f.name)
          const list = top.length ? top.join('、') : '（还没有生成的模型）'
          return {
            insert:
              `@3D混元 用刚生成的 3D 模型装饰 VECTOR // BREACH（com.vectorbreach.game，WebView + WASM 游戏）：` +
              `模型：${list}；放在 ${OUT_DIR}。请把模型接入游戏 assets（assets/kenney），` +
              `重打包 base.apk 并真机验证，先给我方案再动手。`,
            toast: '已把装饰请求放进输入框，发送即可',
          }
        },
      },
    })
  })
}
