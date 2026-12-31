import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { it,expect } from 'vitest'

it('does not pass a PPT-only deployment when asked to validate Word and shared parsing', async () => {
  const ready = {status:'ready',code:'ok',checkedAt:1}
  const info = {ok:true,schemaVersion:42,documentPolicy:{mainOnly:true,planner:true},slideRender:ready,documentParse:ready,
    wordRender:{...ready,status:'disabled',code:'disabled'},models:{chat:{configured:true},productionReady:true,
    antivirus:{available:true}}}
  const server = createServer((_request,response) => response.end(JSON.stringify(info))).listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing port')
    async function check(...args:string[]) {
      const proc = spawn(process.execPath,['deploy/check-slide-render.mjs','--docker',...args],{
        env:{ECHO_PORT:String((address as {port:number}).port),ECHO_SLIDE_RENDER_SOCKET:'/run/echo-slides/render.sock'}})
      let result = ''
      proc.stdout.on('data',b => {result+=b})
      const [status] = await once(proc,'close')
      return {status,output:JSON.parse(result)}
    }
    expect((await check()).status).toBe(0)
    const failed = await check('--word')
    expect(failed.status).toBe(1)
    expect(failed.output.checks.wordRender).toBe(false)
    info.wordRender = ready
    expect((await check('--word')).status).toBe(0)
    info.schemaVersion = 41
    expect((await check('--word')).status).toBe(1)
    info.schemaVersion = 42
    info.documentPolicy.mainOnly = false
    expect((await check('--word')).output.checks.mainOnly).toBe(false)
    info.documentPolicy.mainOnly = true
    info.documentPolicy.planner = false
    expect((await check('--documents')).status).toBe(1)
    info.documentPolicy.planner = true
    info.documentParse = {...ready,status:'failed'}
    expect((await check('--word')).status).toBe(1)
    expect((await check('--documents')).status).toBe(1)
  } finally { server.close() }
})
