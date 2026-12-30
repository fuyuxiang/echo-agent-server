import { createCanvas, loadImage } from '@napi-rs/canvas'

// Decode the synthetic probe from pixels, independently of prompt and server cache.
export async function probeAnswer(body: any, textOnly = false) {
  const content = body.messages.at(-1).content
  const question = JSON.parse(typeof content === 'string' ? content : content[0].text)
  const observations = []
  if (Array.isArray(content) && !textOnly) {
    for (const part of content.filter(p => p.type === 'image_url')) {
      const image = await loadImage(Buffer.from(part.image_url.url.split(',')[1], 'base64'))
      const ctx = createCanvas(image.width, image.height).getContext('2d')
      ctx.drawImage(image, 0, 0)
      const pixel = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data
      const top = Math.min(...pixel(40, 40)) < 100
      let text = top ? '上' : '下'
      for (let i = 0; i < 5; i++) {
        const [r, g, b] = pixel(40 + i * 64, top ? 40 : 120)
        text += r > 200 ? '红' : g > 100 ? '绿' : b > 100 ? '蓝' : '黑'
      }
      const page = observations.length + 1
      observations.push({ id: 'probe-' + page, page, text })
    }
  }
  const answer = { mode:'general', answer:question.marker, factQuestion:'', observations }
  return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }],
    usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } })
}
