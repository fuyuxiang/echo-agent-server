// Read the running API's probe, never user files, model credentials or conversation data.
import { setTimeout as sleep } from 'node:timers/promises'

const docker = process.argv.includes('--docker')
const word = process.argv.includes('--word')
const documents = word || process.argv.includes('--documents')
const required = ['slideRender', ...documents ? ['documentParse'] : [], ...word ? ['wordRender'] : []]
const port = Number(process.env.ECHO_PORT || 8787)
const deadline = Date.now() + (word ? 90_000 : 45_000)
let health
try {
  do {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/health', {
      signal: AbortSignal.timeout(5000), redirect: 'error'
    })
    if (!response.ok) throw new Error()
    health = await response.json()
    if (!required.some(key => health[key]?.status === 'checking' || health[key]?.code === 'worker_busy')) break
    await sleep(1000)
  } while (Date.now() < deadline)
} catch {
  console.error('无法读取本机服务健康状态，请检查进程和 ECHO_PORT。')
  process.exit(1)
}

const { models } = health
const probes = Object.fromEntries(required.map(key => [key,health[key] ?? null]))
const checks = {
  api: health.ok === true,
  schema: Number.isInteger(health.schemaVersion) && health.schemaVersion >= 42,
  mainOnly: health.documentPolicy?.mainOnly === true,
  ...(documents && {planner:health.documentPolicy?.planner === true}),
  production: models?.productionReady === true,
  chat: models?.chat?.configured === true,
  ...Object.fromEntries(Object.entries(probes).map(([key,value]) =>
    [key,value?.status === 'ready' && value.code === 'ok' && value.checkedAt > 0]))
}
if (docker) {
  checks.antivirus = models?.antivirus?.available === true
  checks.workerConfigured = process.env.ECHO_SLIDE_RENDER_SOCKET === '/run/echo-slides/render.sock'
}
console.log(JSON.stringify({ checks, schemaVersion: health.schemaVersion, ...probes }, null, 2))
if (Object.values(checks).some(value => !value)) process.exitCode = 1
