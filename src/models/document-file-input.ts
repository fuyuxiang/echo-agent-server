import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'
import { meteredFetch, settings, usageContext } from '../gateway/usage.js'
import { resolveChatConfig } from './chat-config.js'
import { probeSample } from './connection-check.js'
import { documentCapabilities } from './document-capabilities.js'
import { extractJson } from './structured-chat.js'

const Policy = z.object({
  origin:z.string(), revision:z.string(), consented:z.literal(true), format:z.literal('pdf'),
  source:z.literal('synthetic'), wholeDocument:z.literal(true), deleteSupported:z.literal(true),
  retentionHours:z.number().nonnegative(), maxRetentionHours:z.number().nonnegative()
}).strict()
type Sample = Awaited<ReturnType<typeof probeSample>> & {marker:string}
type Score = {text:number; visual:number; tokens:number|null; cost:number|null; latencyMs:number}

// A closed two-page template. Every page contains just one visible random string
// and one raster. No caller-provided bytes, paths, metadata or other document parts.
function syntheticPdf(samples: Sample[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 7 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  for (const sample of samples) {
    const id = objects.length+1
    const text = 'BT /F 16 Tf 16 184 Td (' + sample.marker + ') Tj ET\nq 336 0 0 160 0 0 cm /I Do Q'
    const jpeg = sample.jpeg()
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 336 220] /Contents ' + (id+1) +
        ' 0 R /Resources << /Font << /F 3 0 R >> /XObject << /I ' + (id+2) + ' 0 R >> >> >>',
      '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream',
      '<< /Type /XObject /Subtype /Image /Width 336 /Height 160 /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
        '/Filter /DCTDecode /Length ' + jpeg.length + ' >>\nstream\n' + jpeg.toString('latin1') + '\nendstream'
    )
  }
  let output = '%PDF-1.5\n'
  const size = objects.length + 1
  let xref = 'xref\n0 ' + size + '\n0000000000 65535 f \n'
  for (const [index, object] of objects.entries()) {
    xref += String(output.length).padStart(10,'0') + ' 00000 n \n'
    output += (index+1) + ' 0 obj\n' + object + '\nendobj\n'
  }
  return Buffer.from(output + xref + 'trailer\n<< /Size ' + size + ' /Root 1 0 R >>\nstartxref\n' + output.length + '\n%%EOF','latin1')
}

/** Isolated operator trial for a file-id chat adapter. A positive synthetic score
 * does not establish retention or a benefit over images for real documents. */
export async function runScopedPdfTrial(db: DB, cfg: Config, policy: unknown, warn: (reason:string) => void) {
  const chat = resolveChatConfig(db,cfg)
  const gate = Policy.safeParse(policy)
  const pricing = settings(db)
  const origin = URL.canParse(chat.baseUrl) && new URL(chat.baseUrl)
  const current = () => {
    const caps = documentCapabilities(db,cfg,resolveChatConfig(db,cfg))
    return gate.success && cfg.scopedFileInput && caps.revision === gate.data.revision && caps.mainImages >= 2
  }
  // The upload ledger is durable even if the process dies before the DELETE.
  const pending = () => db.prepare("SELECT 1 FROM model_calls WHERE source='document_file_upload' AND json_extract(units_json,'$.deleted') IS NOT 1 LIMIT 1").get()
  if (!gate.success || !current() || !chat.configured || !chat.model || !chat.key ||
    !origin || origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash ||
    origin.origin !== gate.data.origin ||
    gate.data.retentionHours > gate.data.maxRetentionHours || pricing.input_price == null || pricing.output_price == null || pending()) {
    warn('blocked')
    return {status:'blocked'}
  }
  const {retentionHours} = gate.data
  const model = chat.model
  const taskId = randomUUID()
  const samples:Sample[] = []
  while (samples.length < 2) {
    const sample = await probeSample()
    if (sample.text !== samples[0]?.text) samples.push({...sample,marker:randomUUID().slice(0,8)})
  }
  const ctx = usageContext.getStore()
  return usageContext.run({...ctx,db,cfg,taskId},async () => {
    const call = async (path:string, source:string, body?:FormData|string) => {
      if (body && !current()) throw new Error('stale')
      const json = typeof body === 'string'
      const response = await meteredFetch(chat.baseUrl + path,{
        method:body ? 'POST' : 'DELETE', body, redirect:'error', signal:AbortSignal.timeout(20_000),
        headers:{authorization:'Bearer '+chat.key,...(json && {'content-type':'application/json'})}
      },{source,model,estimatedTokens:json ? 10240 : 0, units:json ?
        {requestBytes:Buffer.byteLength(body),[source === 'document_pdf_trial' ? 'inputPages' : 'inputImages']:2} : {inputBytes:body ? (body.get('file') as File).size : 0}})
      const result = await response.json()
      if (!response.ok) throw new Error('upstream')
      return result
    }
    async function evaluate(fileId?:string):Promise<Score> {
      const source = fileId ? 'document_pdf_trial' : 'document_image_trial'
      const prompt = '按页顺序返回 JSON {"pages":[{"marker":"该页文字","pixels":"上或下，紧跟从左到右五个色名红绿蓝黑，不加分隔符"}]}。上或下表示色块在图像的上半或下半。'
      const content = [{type:'text',text:prompt}, ...fileId ? [{type:'file',file:{file_id:fileId}}] :
        samples.flatMap(sample => [{type:'text',text:sample.marker},{type:'image_url',image_url:{url:sample.url}}])]
      const result = await call('/chat/completions',source,JSON.stringify({
        model,temperature:0,stream:false,max_tokens:512,messages:[{role:'user',content}]
      }))
      const answer = extractJson(result.choices?.[0]?.message?.content ?? '')
      const parsed = z.object({pages:z.array(z.object({marker:z.string(),pixels:z.string().optional()})).max(2)}).safeParse(answer)
      const rows = parsed.data?.pages ?? []
      const usage = db.prepare('SELECT total_tokens AS tokens,estimated_cost AS cost,finished_at-started_at AS latencyMs FROM model_calls WHERE task_id=? AND source=?')
        .get(taskId,source) as Pick<Score,'tokens'|'cost'|'latencyMs'>
      return {...usage,text:samples.filter((s,i)=>s.marker===rows[i]?.marker).length,
        visual:samples.filter((s,i)=>s.text===rows[i]?.pixels).length}
    }
    let images:Score | undefined, file:Score | undefined
    let fileId:string | undefined
    let deleted = false
    try {
      images = await evaluate()
      if (images.visual !== 2 || images.text !== 2 || images.cost === null || pending()) return {status:'blocked',images}
      const form = new FormData()
      form.set('purpose','user_data')
      form.set('file',new Blob([new Uint8Array(syntheticPdf(samples))],{type:'application/pdf'}),'probe.pdf')
      const upload = await call('/files','document_file_upload',form)
      fileId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).parse(upload.id)
      file = await evaluate(fileId)
    } catch { /* No retry when receipt or usage is unknown. */ }
    finally {
      if (fileId) {
        const receipt = await call('/files/'+fileId,'document_file_delete').catch(()=>null)
        deleted = receipt?.id === fileId && receipt?.deleted === true
        if (deleted) db.prepare("UPDATE model_calls SET units_json=json_set(units_json,'$.deleted',1) WHERE task_id=? AND source='document_file_upload'").run(taskId)
      }
    }
    const status = !deleted && pending() ? 'delete_unconfirmed' :
      !file || file.cost === null || file.text !== 2 ? 'failed' : file.visual === 2 ? 'verified' : 'text_only'
    if (status === 'delete_unconfirmed') warn(status)
    return {status,deleted,retentionHours,file,images}
  })
}
