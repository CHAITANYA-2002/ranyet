import express from 'express'
import { discountFor } from './coupons'

const app = express()
app.use(express.json())

app.post('/api/coupon', (req, res) => {
  const { code, subtotal } = req.body
  const discount = discountFor(code, subtotal)
  res.json({ valid: discount > 0, discount })
})

app.post('/api/pay', (req, res) => {
  if (req.body.total <= 0) {
    res.status(400).json({ error: 'Nothing to pay' })
    return
  }
  res.json({ paid: req.body.total })
})

app.listen(5321, () => console.log('API ready on port 5321'))
