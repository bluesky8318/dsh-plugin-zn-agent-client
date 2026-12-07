// @vitest-environment jsdom
/**
 * 终端链接层的纯函数与打开行为（渲染部分由真实 xterm 验证，这里只锁口径）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { findWebUrls, isSafeWebUrl, openWebUrl } from '../src/client/term-links.ts'

describe('isSafeWebUrl', () => {
  it('accepts http and https in any casing', () => {
    expect(isSafeWebUrl('http://example.com')).toBe(true)
    expect(isSafeWebUrl('https://example.com/a?b=1#c')).toBe(true)
    expect(isSafeWebUrl('HTTPS://EXAMPLE.COM')).toBe(true)
  })

  it('rejects every other scheme and plain garbage', () => {
    for (const value of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://example.com/x',
      'data:text/html,<b>x</b>',
      '//example.com',
      'not a url',
      '',
    ]) {
      expect(isSafeWebUrl(value), value).toBe(false)
    }
  })
})

describe('findWebUrls', () => {
  it('does not swallow trailing punctuation or wrapping brackets', () => {
    const text = 'see https://a.b/c?x=1, and (https://d.e/f) plus http://g.h/i.'
    expect(findWebUrls(text).map((hit) => hit.url)).toEqual([
      'https://a.b/c?x=1',
      'https://d.e/f',
      'http://g.h/i',
    ])
  })

  it('reports offsets that slice back to the matched url', () => {
    const text = 'x https://a.b/c y http://d.e/f'
    const hits = findWebUrls(text)
    expect(hits).toHaveLength(2)
    for (const hit of hits) expect(text.slice(hit.start, hit.end)).toBe(hit.url)
  })

  it('ignores schemes that are not web links', () => {
    expect(findWebUrls('ftp://a.b/c and javascript:alert(1)')).toEqual([])
  })
})

describe('openWebUrl', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens a safe link in a new tab and detaches the opener', () => {
    const fake: { opener: unknown } = { opener: window }
    const open = vi.spyOn(window, 'open').mockReturnValue(fake as unknown as Window)
    expect(openWebUrl('https://example.com/x')).toBe('opened')
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank')
    expect(fake.opener).toBeNull()
  })

  it('reports blocked when the browser refuses the tab', () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    expect(openWebUrl('https://example.com/x')).toBe('blocked')
  })

  it('never hands a non-http scheme to the browser', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    expect(openWebUrl('javascript:alert(1)')).toBe('unsafe')
    expect(open).not.toHaveBeenCalled()
  })
})
