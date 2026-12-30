import { expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { createSlideHealth, checkProbeImage } from '../../src/operations/slide-health.js'

it('rejects blank and damaged PNGs and accepts the probe pattern', async () => {
  const c = createCanvas(1600,900)
  const ctx = c.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0,0,c.width,c.height)
  expect(await checkProbeImage(c.toBuffer('image/png'))).toBe(false)
  ctx.fillStyle = '#162d3a'
  ctx.fillRect(400,200,800,500)
  expect(await checkProbeImage(c.toBuffer('image/png'))).toBe(true)
  expect(await checkProbeImage(Buffer.from('not a png'))).toBe(false)
})

it('shares an in-flight probe, caches the result and permits an immediate recheck', async () => {
  const probe = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('sandbox_denied')
  const health = createSlideHealth(true, probe)
  expect(health.current().status).toBe('checking')
  const result = await Promise.all([health.check(),health.check()])
  expect(probe).toHaveBeenCalledTimes(1)
  expect(result[0]).toMatchObject({status:'ready',checkedAt:expect.any(Number)})
  expect(health.current()).toEqual(result[0])
  expect(probe).toHaveBeenCalledTimes(1)
  expect(await health.check()).toMatchObject({status:'unavailable',code:'sandbox_denied'})
  expect(probe).toHaveBeenCalledTimes(2)
})

it('does not disclose raw errors or perform checks when disabled', async () => {
  const probe = vi.fn().mockRejectedValue(Error('secret'))
  const off = createSlideHealth(false, probe)
  expect(off.current().status).toBe('disabled')
  expect((await off.check()).status).toBe('disabled')
  expect(probe).not.toHaveBeenCalled()
  const state = await createSlideHealth(true, probe).check()
  expect(state.status).toBe('unavailable')
  expect(JSON.stringify(state)).not.toContain('secret')
})
