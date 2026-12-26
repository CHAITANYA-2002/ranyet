import { useState } from 'react'
import { pay } from './api'

const items = [
  { name: 'Sourdough loaf', price: 6 },
  { name: 'Cardamom bun', price: 4 },
]

export function Checkout() {
  const [message, setMessage] = useState('')
  const total = items.reduce((sum, item) => sum + item.price, 0)

  async function submit() {
    await pay(total)
    setMessage('Order placed')
  }

  return (
    <main>
      <h1>Corner Bakery</h1>
      <ul>
        {items.map((item) => (
          <li key={item.name}>{item.name} <span>${item.price}</span></li>
        ))}
      </ul>
      <p className="total">Total <span>${total}</span></p>
      <button className="pay" onClick={submit}>Pay now</button>
      <p role="status">{message}</p>
    </main>
  )
}
