import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { TranslationNoticeView } from '../src/rsc/TranslationNotice.js'

const css = () => renderToStaticMarkup(TranslationNoticeView({ kind: 'machine' }))

describe('notice colors', () => {
  it('lets the machine and reviewed notices follow Color Theory, with the old colors as fallbacks, in light and dark', () => {
    const html = css().replace(/&gt;/g, '>')
    for (const piece of [
      '[data-kind=machine]{--pgn-line:var(--palette-warning-text,#b45309);--pgn-bg:var(--palette-warning-soft,#fffbeb);--pgn-text:var(--palette-warning-text,#78350f)}',
      '[data-kind=reviewed]{--pgn-line:var(--palette-success-text,#047857);--pgn-bg:var(--palette-success-soft,#ecfdf5);--pgn-text:var(--palette-success-text,#064e3b)}',
      '@media (prefers-color-scheme:dark){.pgn[data-kind=machine]{--pgn-line:var(--palette-warning-text,#d97706);--pgn-bg:var(--palette-warning-soft,#451a03);--pgn-text:var(--palette-warning-text,#fef3c7)}.pgn[data-kind=reviewed]{--pgn-line:var(--palette-success-text,#34d399);--pgn-bg:var(--palette-success-soft,#022c22);--pgn-text:var(--palette-success-text,#d1fae5)}}',
    ])
      expect(html).toContain(piece)
  })
  it('leaves no bare color in the kind rules', () => {
    const bare = css().replace(/var\([^()]*\)/g, '')
    const kinds = bare.split('\n').filter((l) => l.includes('data-kind='))
    expect(kinds.join('\n').match(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/gi) ?? []).toEqual([])
  })
})
