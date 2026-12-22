import { describe, expect, it } from 'vitest'
import { engineText, matchScore, nextInGrid, rankMatches, sameTarget, uriTarget, wordScore } from './connect-search.js'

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

describe('sameTarget', () => {
  const pg = { type: 'postgres', host: '127.0.0.1', port: 5432, database: 'shop' }
  it('matches the same database however loopback is spelled', () => {
    expect(sameTarget({ ...pg, host: 'localhost' }, pg)).toBe(true)
    expect(sameTarget({ ...pg, port: '5432' }, pg)).toBe(true)
  })
  it('keeps another database, port, engine or tunnel apart', () => {
    expect(sameTarget({ ...pg, database: 'blog' }, pg)).toBe(false)
    expect(sameTarget({ ...pg, port: 5433 }, pg)).toBe(false)
    expect(sameTarget({ ...pg, type: 'mysql' }, pg)).toBe(false)
    expect(sameTarget({ ...pg, ssh: { host: 'bastion' } }, pg)).toBe(false)
  })
  it('reads the address out of a URI or endpoint', () => {
    expect(sameTarget({ type: 'mongodb', uri: 'mongodb://u:p@localhost:27017/app' }, { type: 'mongodb', uri: 'mongodb://127.0.0.1:27017/' })).toBe(true)
    expect(sameTarget({ type: 'couchdb', url: 'http://localhost:5984' }, { type: 'couchdb', url: 'http://127.0.0.1:5985' })).toBe(false)
  })
  it('compares files by path and Redis by number', () => {
    expect(sameTarget({ type: 'sqlite', filePath: '/a.db' }, { type: 'sqlite', filePath: '/a.db' })).toBe(true)
    expect(sameTarget({ type: 'sqlite', filePath: ':memory:' }, { type: 'sqlite', filePath: ':memory:' })).toBe(false)
    const redis = { type: 'redis', host: '127.0.0.1', port: 6379, db: 0 }
    expect(sameTarget({ ...redis, db: undefined }, redis)).toBe(true)
    expect(sameTarget({ ...redis, db: 2 }, redis)).toBe(false)
  })
})

describe('nextInGrid', () => {
  // Three across, five in all: 0 1 2 / 3 4.
  const cells = [0, 1, 2, 3, 4].map((i) => {
    const left = (i % 3) * 100
    const top = Math.floor(i / 3) * 36
    return { left, right: left + 96, top, bottom: top + 36 }
  })
  it('keeps to the column and wraps', () => {
    expect(nextInGrid(cells, 1, 'down')).toBe(4)
    expect(nextInGrid(cells, 2, 'down')).toBe(4) // nearest in the short last row
    expect(nextInGrid(cells, 4, 'down')).toBe(0)
    expect(nextInGrid(cells, 4, 'up')).toBe(1)
    expect(nextInGrid(cells, 0, 'up')).toBe(4)
  })
  it('stays on its line, and says when there is nothing that way', () => {
    expect(nextInGrid(cells, 0, 'right')).toBe(1)
    expect(nextInGrid(cells, 2, 'right')).toBe(2)
    expect(nextInGrid(cells, 3, 'left')).toBe(3)
  })
  it('starts at the first row, or nowhere', () => {
    expect(nextInGrid(cells, -1, 'down')).toBe(0)
    expect(nextInGrid([], 0, 'down')).toBe(-1)
  })
})
