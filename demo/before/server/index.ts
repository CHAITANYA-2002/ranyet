import express from 'express'

const app = express()
app.use(express.json())

app.post('/api/pay', (req, res) => {
  res.json({ paid: req.body.total })
})

app.listen(5321, () => console.log('API ready on port 5321'))
