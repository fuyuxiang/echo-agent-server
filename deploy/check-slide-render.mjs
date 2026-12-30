// Read the running API's probe, never user files, model credentials or conversation data.
import { setTimeout as sleep } from 'node:timers/promises'

const docker = process.argv.includes('--docker')
const port = Number(process.env.ECHO_PORT || 8787)
const deadline = Date.now() + 45_000
let health
try {
  do {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/health', {
      signal: AbortSignal.timeout(5000), redirect: 'error'
    })
    if (!response.ok) throw new Error()
    health = await response.json()
    if (health.slideRender?.status !== 'checking' && health.slideRender?.code !== 'worker_busy') break
    await sleep(1000)
  } while (Date.now() < deadline)
} catch {
  console.error('无法读取本机服务健康状态，请检查进程和 ECHO_PORT。')
  process.exit(1)
}

const { models, slideRender } = health
const checks = {
  api: health.ok === true,
  schema: health.schemaVersion === 36,
  production: models?.productionReady === true,
  chat: models?.chat?.configured === true,
  visionConfigured: models?.vlm?.configured === true,
  slideRender: slideRender?.status === 'ready' && slideRender.code === 'ok' && slideRender.checkedAt > 0
}
if (docker) {
  checks.antivirus = models?.antivirus?.available === true
  checks.workerConfigured = process.env.ECHO_SLIDE_RENDER_SOCKET === '/run/echo-slides/render.sock'
}
console.log(JSON.stringify({ checks, schemaVersion: health.schemaVersion, slideRender: slideRender ?? null }, null, 2))
if (Object.values(checks).some(value => !value)) process.exitCode = 1
