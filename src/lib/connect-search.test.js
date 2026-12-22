import { describe, expect, it } from 'vitest'
import { engineText, matchScore, rankMatches, uriTarget, wordScore } from './connect-search.js'

const names = (/** @type {{ name: string }[]} */ xs) => xs.map((x) => x.name)
const textOf = (/** @type {any} */ c) => ({ label: c.name, rest: `${c.type} ${c.host ?? ''}` })

describe('wordScore', () => {
  it('ranks a start above a word start above the middle', () => {
    expect(wordScore('orders', 'or')).toBe(3)
    expect(wordScore('eu-orders', 'or')).toBe(2)
    expect(wordScore('majorca', 'or')).toBe(1)
    expect(wordScore('users', 'or')).toBe(0)
  })
  it('finds a later word start behind a match inside a word', () => {
    expect(wordScore('majorca orders', 'or')).toBe(2)
  })
})

describe('rankMatches', () => {
  const list = [
    { name: 'majorca', type: 'mysql' },
    { name: 'eu orders', type: 'postgres', host: 'db.eu.example.com' },
    { name: 'orders', type: 'postgres', host: '10.0.0.4' },
    { name: 'cache', type: 'redis', host: 'orders-cache.internal' },
  ]
  it('keeps the order it was given when nothing is typed', () => {
    expect(rankMatches(list, '  ', textOf)).toBe(list)
  })
  it('puts names before hosts and starts before middles', () => {
    expect(names(rankMatches(list, 'or', textOf))).toEqual(['orders', 'eu orders', 'majorca', 'cache'])
  })
  it('needs every word, in any order', () => {
    expect(names(rankMatches(list, 'postgres eu', textOf))).toEqual(['eu orders'])
    expect(rankMatches(list, 'redis eu', textOf)).toEqual([])
  })
  it('keeps recency between equal matches', () => {
    const same = [{ name: 'app b', type: 'x' }, { name: 'app a', type: 'x' }]
    expect(names(rankMatches(same, 'app', textOf))).toEqual(['app b', 'app a'])
  })
})

describe('engines', () => {
  const engines = [
    { value: 'postgres', label: 'PostgreSQL', keywords: ['Relational'] },
    { value: 'mssql', label: 'SQL Server', keywords: ['Relational'] },
    { value: 'sqlite', label: 'SQLite', keywords: ['Local file'] },
  ]
  it('answers to the short names people type', () => {
    expect(rankMatches(engines, 'pg', engineText)[0].value).toBe('postgres')
    expect(rankMatches(engines, 'sqlserver', engineText)[0].value).toBe('mssql')
  })
  it('prefers the exact label', () => {
    expect(rankMatches(engines, 'sqlite', engineText)[0].value).toBe('sqlite')
    expect(matchScore('sqlite', 'SQLite')).toBeGreaterThan(matchScore('sqlite', 'SQLite In-Memory'))
  })
})

describe('uriTarget', () => {
  it('never prints the user or the password', () => {
    expect(uriTarget('postgres://me:s3cret@db.example.com:5432/app?sslmode=require')).toBe('db.example.com:5432/app')
    expect(uriTarget('postgres://me:p@ss@db.example.com/app')).toBe('db.example.com/app')
    expect(uriTarget('postgres://me:p/w@db.example.com/app')).toBe('db.example.com/app')
    expect(uriTarget('postgres://me:a#b?c@db.example.com/app')).toBe('db.example.com/app')
    expect(uriTarget('sqlserver://db.example.com:1433;database=app;user=sa;password=s3cret')).toBe('db.example.com:1433')
    expect(uriTarget('mongodb+srv://u:p@cluster0.mongodb.net/')).toBe('cluster0.mongodb.net')
  })
  it('leaves a file path alone', () => {
    expect(uriTarget('/data/shop.db')).toBe('/data/shop.db')
    expect(uriTarget('C:\\data\\shop.db')).toBe('C:\\data\\shop.db')
  })
})
