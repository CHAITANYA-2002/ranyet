/**
 * Programs read the text of functions: to inline a script in a page, to hash them, to run them in a page or a
 * worker. They must get the text as the user wrote it, and ranyet must know that it may have run elsewhere.
 * This function goes into pages as source, so it uses nothing from outside.
 */
export function hideMarkers(target: { toString: () => string }, taken: (script: number, marks: number[]) => void): void {
  const real = target.toString
  const { apply } = Reflect
  const proxy: () => string = new Proxy(real, {
    apply(fn, self, args) {
      const text = apply(fn, self === proxy ? real : self, args) as string
      if (typeof text !== 'string' || !text.includes('__ran')) return text
      try {
        const found = new Map<number, number[]>()
        for (const [, id, mark] of text.matchAll(/__ran(\d+)\((\d+)\)/g)) found.set(Number(id), [...(found.get(Number(id)) ?? []), Number(mark)])
        found.forEach((marks, id) => taken(id, marks))
      } catch { /* the text matters more */ }
      // The text of an arrow function can end before the last sign.
      return text.replace(/\/\*\+ran\*\/[^]*?(\/\*-ran\*\/|$)/g, '')
    },
  })
  Object.defineProperty(target, 'toString', { value: proxy, writable: true, configurable: true, enumerable: false })
}
