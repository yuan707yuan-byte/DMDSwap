import { describe, expect, it } from 'vitest'
import { addressForTab, tabFromLocation } from './route'

describe('Analytics address', () => {
  it('opens Analytics from #analytics and from the older /analytics path', () => {
    expect(tabFromLocation('/', '#analytics')).toBe('analytics')
    expect(tabFromLocation('/', '#Analytics')).toBe('analytics')
    expect(tabFromLocation('/analytics', '')).toBe('analytics')
    expect(tabFromLocation('/analytics/', '')).toBe('analytics')
    expect(tabFromLocation('/', '')).toBe('swap')
    expect(tabFromLocation('/', '#other')).toBe('swap')
  })
  it('never puts a path the server must know about in the address bar', () => {
    expect(addressForTab('analytics', '/', '', '')).toBe('/#analytics')
    expect(addressForTab('analytics', '/analytics', '?ref=x', '')).toBe('/?ref=x#analytics')
    expect(addressForTab('analytics', '/', '', '#analytics')).toBeNull()
    expect(addressForTab('swap', '/', '', '#analytics')).toBe('/')
    expect(addressForTab('pools', '/analytics', '?ref=x', '')).toBe('/?ref=x')
    expect(addressForTab('swap', '/', '?ref=x', '')).toBeNull()
  })
})
