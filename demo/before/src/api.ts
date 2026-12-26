export async function pay(total: number) {
  await fetch('/api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ total }) })
}
