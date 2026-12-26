interface Coupon {
  valid: boolean
  discount: number
}

const post = (path: string, body: object) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export async function applyCoupon(code: string, subtotal: number): Promise<Coupon> {
  const response = await post('/api/coupon', { code, subtotal })
  return response.json()
}

export async function pay(total: number, attempt = 1): Promise<void> {
  const response = await post('/api/pay', { total })
  if (response.ok) return
  if (attempt < 3) {
    await new Promise((resolve) => setTimeout(resolve, attempt * 500))
    return pay(total, attempt + 1)
  }
  throw new Error('Payment failed after 3 attempts')
}
