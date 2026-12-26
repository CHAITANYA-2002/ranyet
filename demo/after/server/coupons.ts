const coupons: Record<string, { percent: number; expires: string }> = {
  WELCOME: { percent: 20, expires: '2030-01-01' },
  SUMMER: { percent: 50, expires: '2025-08-31' },
}

export function discountFor(code: string, subtotal: number): number {
  const coupon = coupons[code.trim().toUpperCase()]
  if (!coupon) return 0
  if (new Date(coupon.expires) < new Date()) {
    console.warn(`Expired coupon: ${code}`)
    return 0
  }
  return Math.round(subtotal * coupon.percent) / 100
}
