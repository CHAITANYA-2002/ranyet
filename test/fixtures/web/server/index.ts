import express, { type Request, type Response } from 'express'

interface Payment { ok: boolean; total: number }

const app = express()

function total(prices: number[]): number {
  if (prices.length === 0) {
    throw new Error('empty cart')
  }
  return prices.reduce((sum, p) => sum + p, 0)
}

app.get('/api/pay', (_req: Request, res: Response) => {
  const payment: Payment = { ok: true, total: total([1, 2]) }
  res.json(payment)
})

app.get('/api/refund', (_req: Request, res: Response) => {
  res.json({ ok: false })
})

app.listen(5598, () => console.log('api http://localhost:5598'))
