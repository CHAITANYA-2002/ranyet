import { useState } from 'react'

interface Item {
  id: number
  name: string
}

type Status = 'idle' | 'done'

export function parseBad(input: string): number {
  const data = JSON.parse(input) as Item
  const id: number = data.id
  return id
}

export function App() {
  const [status, setStatus] = useState<Status>('idle')
  const items: Item[] = [{ id: 1, name: 'a' }]

  async function checkout() {
    const res = await fetch('/api/pay')
    if (!res.ok) {
      setStatus('idle')
      return
    }
    setStatus('done')
  }

  function broken() {
    try {
      parseBad('{nope')
    } catch {
      setStatus('idle')
    }
  }

  function explode() {
    const missing = undefined as unknown as string
    setStatus(missing.length ? 'done' : 'idle')
  }

  return (
    <main>
      <h1>{status}</h1>
      <button
        id="pay"
        onClick={checkout}
      >
        Pay
      </button>
      <button id="broken" onClick={broken}>Broken</button>
      <button id="uncaught" onClick={explode}>Explode</button>
      <button id="never" onClick={() => setStatus('done')}>Never</button>
      {items.map((item) => (
        <p key={item.id}>{item.name}</p>
      ))}
      {status === 'done' && <b>Paid</b>}
    </main>
  )
}
