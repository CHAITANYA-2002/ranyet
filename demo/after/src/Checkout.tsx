import { useState, type FormEvent } from 'react'
import { applyCoupon, pay } from './api'

const items = [
  { name: 'Sourdough loaf', price: 6 },
  { name: 'Cardamom bun', price: 4 },
]

export function Checkout() {
  const [message, setMessage] = useState('')
  const [code, setCode] = useState('')
  const [discount, setDiscount] = useState(0)
  const subtotal = items.reduce((sum, item) => sum + item.price, 0)
  const total = subtotal - discount

  async function redeem(event: FormEvent) {
    event.preventDefault()
    const coupon = await applyCoupon(code, subtotal)
    if (!coupon.valid) {
      setDiscount(0)
      setMessage('That coupon has expired')
      return
    }
    setDiscount(coupon.discount)
    setMessage(`You saved $${coupon.discount}`)
  }

  async function submit() {
    try {
      await pay(total)
      setMessage('Order placed')
    } catch {
      setMessage('Payment failed. Your card was not charged.')
    }
  }

  return (
    <main>
      <h1>Corner Bakery</h1>
      <ul>
        {items.map((item) => (
          <li key={item.name}>{item.name} <span>${item.price}</span></li>
        ))}
      </ul>
      <form onSubmit={redeem}>
        <input aria-label="Coupon" placeholder="Coupon" value={code} onChange={(e) => setCode(e.target.value)} />
        <button id="apply">Apply</button>
      </form>
      <p className="total">Total <span>${total}</span></p>
      <button className="pay" onClick={submit}>Pay now</button>
      <p role="status">{message}</p>
    </main>
  )
}
