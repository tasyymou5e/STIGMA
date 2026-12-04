import { describe, it, expect } from 'vitest'
import { numParam, safeMimetype, attachmentDisposition } from '../src/routes/attachments.js'

describe('numParam', () => {
  it('accepts positive integers', () => {
    expect(numParam({ id: '42' }, 'id')).toBe(42)
  })
  it.each(['abc', '', '0', '-1', '1.5', '1e3', ' 7', '99999999999999999999'])('rejects %j with a 400', (v) => {
    expect(() => numParam({ id: v }, 'id')).toThrow(expect.objectContaining({ statusCode: 400 }))
  })
  it('rejects a missing parameter', () => {
    expect(() => numParam({}, 'id')).toThrow(expect.objectContaining({ statusCode: 400 }))
  })
})

describe('safeMimetype', () => {
  it('keeps known-safe types', () => {
    expect(safeMimetype('application/pdf')).toBe('application/pdf')
    expect(safeMimetype('Text/Plain; charset=utf-8')).toBe('text/plain')
  })
  it.each(['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'text/javascript', '', null, 'garbage'])(
    'downgrades %j to octet-stream',
    (v) => {
      expect(safeMimetype(v as string)).toBe('application/octet-stream')
    }
  )
})

describe('attachmentDisposition', () => {
  it('quotes safely and adds a UTF-8 name', () => {
    const d = attachmentDisposition('ré"port\\.pdf')
    expect(d).toBe(`attachment; filename="r__port_.pdf"; filename*=UTF-8''r%C3%A9%22port%5C.pdf`)
  })
})
