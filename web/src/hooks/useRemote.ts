import { useCallback, useEffect, useRef, useState } from 'react'

export function useRemote<T>(fetcher: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const sequence = useRef(0)

  const reload = useCallback(async () => {
    const request = ++sequence.current
    setLoading(true)
    setError('')
    try {
      const value = await fetcher()
      if (request === sequence.current) setData(value)
    } catch (cause) {
      if (request === sequence.current) {
        setError(cause instanceof Error ? cause.message : '加载失败')
      }
    } finally {
      if (request === sequence.current) setLoading(false)
    }
  }, deps)

  useEffect(() => {
    void reload()
    return () => { sequence.current++ }
  }, [reload])

  return { data, loading, error, reload }
}
