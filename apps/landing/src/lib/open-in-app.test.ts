import { describe, expect, it } from 'vitest'

import {
  getLocaleOfLanguage,
  getOpenPlanHref,
  getOpenTarget,
} from './open-in-app'

describe('where the page that opens the app leads', () => {
  it('keeps the plan and where it came from, in the app and on the web', () => {
    const href = getOpenPlanHref({ plan: 'plus', source: 'landing_pricing' })
    expect(href).toBe(
      '/open?to=%2Fsettings%2Fplan&plan=plus&source=landing_pricing',
    )

    expect(getOpenTarget(new URL(href, 'https://folo.is').search)).toEqual({
      web: 'https://app.folo.is/settings/plan?plan=plus&source=landing_pricing',
      app: 'folo://settings/plan?plan=plus&source=landing_pricing',
      isPlanPage: true,
    })
  })

  it.each([
    ['/share/feeds/123', 'folo://feed?id=123'],
    ['/share/lists/123', 'folo://list?id=123'],
    ['/&follow=123&follow_type=feed', 'folo://add?id=123&type=feed'],
    ['/&follow=123&follow_type=list', 'folo://add?id=123&type=list'],
    // The app has no address for these, and just opens
    ['/timeline/articles/all/pending', 'folo://'],
    ['/', 'folo://'],
  ])('opens %s in the app as %s', (to, app) => {
    expect(getOpenTarget(`?to=${to}`).app).toBe(app)
  })

  it('opens any page of the web app on a computer', () => {
    expect(getOpenTarget('?to=/timeline/articles/all/1').web).toBe(
      'https://app.folo.is/timeline/articles/all/1',
    )
    expect(getOpenTarget('?to=/&follow=123&follow_type=feed').web).toBe(
      'https://app.folo.is/?follow=123&follow_type=feed',
    )
    expect(getOpenTarget('').web).toBe('https://app.folo.is/')
  })

  it.each([
    'https://example.com',
    '//example.com/settings/plan',
    '/\\example.com',
    'javascript:alert(1)',
    'http://',
  ])('never leads to another site: %s', (to) => {
    const target = getOpenTarget(`?${new URLSearchParams({ to })}`)

    expect(target.web).toBe('https://app.folo.is/')
    expect(target.app).toBe('folo://')
  })

  it('speaks the language of the browser', () => {
    expect(
      ['zh-CN', 'zh-TW', 'ja', 'ja-JP', 'en-US', 'fr', ''].map(
        getLocaleOfLanguage,
      ),
    ).toEqual(['zh', 'zh', 'jp', 'jp', 'en', 'en', 'en'])
  })
})
