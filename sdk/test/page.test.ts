/**
 * The page in a real browser. Playwright is not a dependency, so this only runs when told where it is:
 * TEST_PLAYWRIGHT=<folder of playwright-core> npm test
 * TEST_BROWSER is chromium, firefox or webkit. TEST_CHROME=<chrome> uses that one instead of Playwright's.
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import { createReference, createStudio } from '../src/index.ts'
import { toNodeHandler } from '../src/integrations/node.ts'

const { TEST_PLAYWRIGHT: lib, TEST_CHROME: executablePath, TEST_BROWSER: kind = 'chromium' } = process.env
const chromium = kind === 'chromium'

/** The SQL editor of the tab in front, once it is there. */
const sqlOf = async (p: any, view = '.view:not([hidden]) ') => { const e = p.locator(`${view}.cm-content`); await e.waitFor(); return e }
const fillSql = async (p: any, e: any, text: string) => { await e.click(); await p.keyboard.press('Control+KeyA'); await p.waitForTimeout(30); await p.keyboard.insertText(text) }
const textOf = (e: any): Promise<string> => e.evaluate((x: any) => [...x.querySelectorAll('.cm-line')].map((l: any) => l.textContent).join('\n'))

// WebKit draws every page in one process and without a graphics card here: with four large ones at once, a frame took seconds.
describe('page', { skip: !lib, concurrency: kind === 'webkit' ? 2 : 4 }, () => {
  let browser: any
  const servers: Server[] = []
  before(async () => {
    browser = await createRequire(import.meta.url)(lib!)[kind].launch(chromium ? { executablePath, args: ['--no-sandbox'] } : { firefoxUserPrefs: { 'dom.events.testing.asyncClipboard': true } })
  })
  after(async () => {
    await browser?.close()
    for (const s of servers) { s.closeAllConnections(); s.close() }
  })

  async function open(path = '', options: object = { auth: false, write: true }, page: object = {}) {
    const db = new DatabaseSync(':memory:')
    db.exec(`create table users (id integer primary key, name text not null, age int, vip boolean not null default 0, bio text, meta json, twice int generated always as (age * 2));
      create table posts (id integer primary key, user_id int references users(id), title text);
      create table empty (id integer primary key, a text);
      create table pairs (a int, b text, v text, primary key (a, b));
      create table nokey (v text);
      create table loose (id integer primary key, v);
      insert into loose values (1, 5), (2, 'five');
      insert into nokey values ('x');
      insert into pairs values (1, 'x', 'one'), (1, 'y', 'two');
      insert into users (name, age, bio, meta) with recursive g(n) as (select 1 union all select n + 1 from g where n < 3000) select 'user ' || n, n % 90, case when n = 3 then printf('%.3000c', 'z') when n % 2 then null else 'bio, "' || n || '"' end, '{"n":' || n || '}' from g;
      insert into posts (user_id, title) select id, 'post ' || id from users where id <= 50;
      create view adults as select * from users where age > 17;`)
    const { reference, ...rest } = options as { reference?: boolean }
    const studio = (reference ? createReference : createStudio)({ db, ...rest } as any)
    const server = createServer((q, r) => toNodeHandler(studio)(q, r)).listen(0)
    servers.push(server)
    await new Promise((r) => server.once('listening', r))
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 }, acceptDownloads: true, ...(kind !== 'firefox' && { permissions: ['clipboard-read', ...(chromium ? ['clipboard-write'] : [])] }), ...page })
    const p = await ctx.newPage()
    p.setDefaultTimeout(4000)
    const errors: string[] = []
    // WebKit says this of a call that a reload cuts off.
    const cut = /due to access control checks/
    p.on('pageerror', (e: Error) => cut.test(e.message) || errors.push(e.message))
    p.on('console', (m: any) => m.type() === 'error' && !/status of 4/.test(m.text()) && !cut.test(m.text()) && errors.push(m.text()))
    // Playwright sometimes misses the end of this in Firefox, with the page all there. The next line is what counts.
    await p.goto(`http://127.0.0.1:${(server.address() as any).port}/admin/db${path}`, { waitUntil: 'commit' }).catch(() => {})
    await p.waitForSelector('.sk *', { state: 'attached' })
    const view = '.view:not([hidden]) '
    /** The element of a cell, by row number and column name. */
    const cell = async (row: number, name: string) => {
      const i = await p.locator(`${view}.gh .gc b`).allTextContents()
      const at = i.indexOf(name)
      assert.ok(at >= 0, `${name} is not on screen: ${i}`)
      return p.locator(`${view}.gw[aria-rowindex="${row}"] .gc`).nth(at)
    }
    const text = async (row: number, name: string) => (await cell(row, name)).textContent()
    /** The grid draws in the next frame, so what it shows is asked for until it is there. */
    const shows = (row: number, name: string, want: string) => eventually(async () => assert.equal(await text(row, name), want))
    const ready = () => p.waitForSelector(`${view}.gw:not([hidden]) .gc:not(:empty)`)
    const done = async () => { assert.deepEqual(errors, []); await ctx.close() }
    return { db, p, cell, shows, ready, done, view, get: (sql: string): any => db.prepare(sql).get() }
  }
  /** What a paste would give. Read by pasting, since not every browser lets a page read. */
  async function pasted(p: any): Promise<string> {
    const q = await p.context().newPage()
    await q.setContent('<textarea autofocus></textarea>')
    await q.focus('textarea')
    await q.keyboard.press('Control+v')
    const t = await q.inputValue('textarea')
    await q.close()
    return t
  }
  async function eventually<T>(fn: () => T | Promise<T>, ms = 3000): Promise<T> {
    const until = Date.now() + ms
    for (;;) {
      try { return await fn() } catch (e) { if (Date.now() > until) throw e }
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  /** Rests the pointer on a spot until `fn` holds. Headless Firefox says now and then that a still pointer left the window, so it moves a little, as a hand does. */
  async function rest(p: any, x: number, y: number, fn: () => unknown) {
    let n = 0
    await eventually(async () => {
      await p.mouse.move(x + (n++ % 2), y)
      await new Promise((r) => setTimeout(r, 120))
      await fn()
    })
  }

  it('keeps the rows under the header on a site with Tailwind', async () => {
    const { p, ready, done, view } = await open('?table=pairs')
    await ready()
    await p.evaluate(() => { const s = new CSSStyleSheet(); s.replaceSync('.grid { display: grid }'); document.adoptedStyleSheets.push(s) })
    const [head, body] = [(await p.locator(`${view}.gh`).boundingBox())!, (await p.locator(`${view}.gb`).boundingBox())!]
    assert.equal(body.y, head.y + head.height)
    await done()
  })

  it('edits, undoes, reviews and saves', async () => {
    const { db, p, cell, shows, ready, done, get } = await open('?table=users')
    db.exec('delete from posts where user_id = 4')
    await ready()
    await (await cell(1, 'name')).click()
    await p.keyboard.type('Ada')
    await p.keyboard.press('Enter')
    await shows(1, 'name', 'Ada')
    // Enter went down one row; typing there and Escape leaves it as it was.
    await p.keyboard.type('nope')
    await p.keyboard.press('Escape')
    await shows(2, 'name', 'user 2')
    await (await cell(2, 'age')).click()
    await p.keyboard.press('Delete')
    await shows(2, 'age', 'NULL')
    await p.keyboard.press('Control+z')
    await shows(2, 'age', '2')
    await (await cell(2, 'vip')).click()
    await p.keyboard.press('Space')
    await (await cell(4, 'name')).click()
    await p.keyboard.press('Control+Delete')
    assert.equal(get('select name from users where id = 1').name, 'user 1', 'nothing is written before Save')
    await p.click('text=Review SQL')
    const sql = await p.textContent('dialog pre')
    assert.match(sql, /UPDATE .*"name" = 'Ada' WHERE "id" = 1/)
    assert.match(sql, /DELETE FROM .* WHERE "id" = 4/)
    await p.keyboard.press('Escape')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('text=Saved 3 changes')
    assert.equal(get('select name from users where id = 1').name, 'Ada')
    assert.equal(get('select vip from users where id = 2').vip, 1)
    assert.equal(get('select count(*) n from users where id = 4').n, 0)
    await shows(4, 'name', 'user 5')
    await done()
  })

  it('adds rows, and says what the database said when it refuses', async () => {
    const { p, cell, shows, ready, done, get } = await open('?table=users')
    await ready()
    await p.click('[title="Add a row"]')
    await shows(1, 'name', 'required')
    await (await cell(1, 'age')).dblclick()
    await p.keyboard.type('41')
    await p.keyboard.press('Tab')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('.toasts .bad')
    assert.match(await p.textContent('.toasts .bad'), /NOT NULL/)
    assert.equal(await p.textContent('.savebar b'), '1', 'the edits are still there')
    await (await cell(1, 'name')).click()
    await p.keyboard.type('New')
    await p.keyboard.press('Enter')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('.savebar', { state: 'detached' })
    assert.deepEqual({ ...get("select age, twice from users where name = 'New'") }, { age: 41, twice: 82 })
    assert.equal(await p.locator('.toasts .bad').count(), 0, 'an old refusal does not stay beside a save')
    await done()
  })

  it('keeps the edits when the server goes away, and reads again when it is back', async () => {
    const { p, cell, shows, ready, view } = await open('?table=users')
    await ready()
    await p.route('**/api/{save,rows}', (r: any) => r.abort())
    await (await cell(2, 'name')).click()
    await p.keyboard.type('Kept')
    await p.keyboard.press('Enter')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('.toasts .bad >> text="Not saved"')
    await p.click('[title="Add a row"]')
    await p.keyboard.press('Control+s')
    // A new row may have gone in before the line broke. Saying it did not would be a guess.
    await p.waitForSelector('.toasts .bad >> text="Perhaps not saved"')
    const [bar, note] = [await p.locator(`${view}.savebar`).boundingBox(), await p.locator('.toasts .bad').boundingBox()]
    assert.ok(note.y + note.height <= bar.y, 'the notice is not over Save')
    await shows(3, 'name', 'Kept')
    await p.click('.side nav >> text=posts')
    await p.waitForSelector(`${view}.note.bad`)
    await p.click('.tabs [role=tab] >> nth=0')
    await p.unroute('**/api/{save,rows}')
    await p.click('.tabs [role=tab] >> nth=1')
    await ready()
    await p.context().close()
  })

  it('keeps edits with their rows while the list is saved and read again', async () => {
    const { p, cell, ready, done, get, db, view } = await open('?table=users')
    await ready()
    db.exec('update users set age = 100 - id')
    // Sorted by what is about to change, so the rows trade places.
    await p.locator(`${view}.gh .gc`, { hasText: 'age' }).click()
    await eventually(async () => assert.equal(await (await cell(1, 'age')).textContent(), '-2900'))
    // Held back until the test lets them go, so nothing here depends on how fast a browser types.
    const letGo: Record<string, () => void> = {}
    for (const call of ['save', 'rows']) {
      const wait = new Promise<void>((x) => (letGo[call] = x))
      await p.route(`**/api/${call}`, async (r: any) => { await wait; await r.continue().catch(() => {}) })
    }
    const edit = async (row: number, name: string, text: string) => {
      const id = Number(await (await cell(row, 'id')).textContent())
      await (await cell(row, name)).dblclick()
      await p.keyboard.press('Control+a')
      await p.keyboard.type(text)
      return id
    }
    const top = await edit(1, 'age', '999')
    await p.keyboard.press('Enter')
    const saved = p.waitForResponse('**/api/save')
    const reading = p.waitForRequest('**/api/rows')
    await p.keyboard.press('Control+s')
    const a = await edit(3, 'name', 'while saving')
    await p.keyboard.press('Enter')
    letGo.save!()
    await saved
    await reading
    const b = await edit(5, 'name', 'while loading')
    await p.keyboard.press('Enter')
    const c = await edit(8, 'name', 'open all along')
    letGo.rows!()
    await eventually(async () => assert.notEqual(Number(await (await cell(1, 'id')).textContent()), top))
    await p.keyboard.press('Enter')
    assert.equal(await p.textContent(`${view}.savebar b`), '3')
    assert.equal(get(`select age from users where id = ${top}`).age, 999)
    await p.unrouteAll({ behavior: 'ignoreErrors' })
    await p.keyboard.press('Control+s')
    await p.waitForSelector(`${view}.savebar`, { state: 'detached' })
    assert.deepEqual([a, b, c].map((id) => get(`select name from users where id = ${id}`).name), ['while saving', 'while loading', 'open all along'])
    assert.equal(get("select count(*) n from users where name like 'while%' or name like 'open%'").n, 3)
    await done()
  })

  it('keeps an edit whose row a save has sorted out of sight', async () => {
    const { p, cell, ready, done, get, db, view } = await open('?table=users')
    await ready()
    db.exec('update users set age = id')
    await p.locator(`${view}.gh .gc`, { hasText: 'age' }).click()
    await eventually(async () => assert.equal(await (await cell(1, 'age')).textContent(), '1'))
    let letGo = () => {}
    const wait = new Promise<void>((x) => (letGo = x))
    await p.route('**/api/rows', async (r: any) => { await wait; await r.continue().catch(() => {}) })
    await (await cell(2, 'age')).dblclick()
    await p.keyboard.press('Control+a')
    await p.keyboard.type('1500')
    const reading = p.waitForRequest('**/api/rows')
    await p.keyboard.press('Control+s')
    await reading
    // Row 2 is saved and will be far down. Its name is typed before the new list is here.
    await (await cell(2, 'name')).dblclick()
    await p.keyboard.press('Control+a')
    await p.keyboard.type('still here')
    const read = p.waitForResponse('**/api/rows')
    letGo()
    await read
    await p.waitForTimeout(100)
    await p.keyboard.press('Enter')
    assert.equal(await p.textContent(`${view}.savebar b`), '1')
    await p.keyboard.press('Control+s')
    await p.waitForSelector(`${view}.savebar`, { state: 'detached' })
    assert.deepEqual({ ...get('select name, age from users where id = 2') }, { name: 'still here', age: 1500 })
    // Nothing is being edited any more, so the list is the new one.
    await eventually(async () => assert.equal(await (await cell(2, 'id')).textContent(), '3'))
    await done()
  })

  it('has nothing to edit in an empty list', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.fill(`${view}input[aria-label^="Search"]`, 'no such person')
    await p.waitForSelector(`${view}.note >> text=Nothing matches.`)
    await p.keyboard.press('ArrowDown')
    await p.keyboard.press('Control+a')
    await p.keyboard.type('x')
    await p.keyboard.press('Enter')
    assert.equal(await p.locator(`${view}textarea.edit, ${view}.edit textarea, ${view}.savebar`).count(), 0)
    await p.keyboard.press('Control+s')
    await done()
  })

  // WebKit without a window has no clipboard to paste from.
  it('copies and pastes blocks', { skip: kind === 'webkit' }, async () => {
    const { p, cell, shows, ready, done } = await open('?table=users')
    await ready()
    await (await cell(1, 'name')).click()
    await p.keyboard.press('Shift+ArrowDown')
    await p.keyboard.press('Shift+ArrowRight')
    await p.keyboard.press('Control+c')
    assert.equal(await pasted(p), 'user 1\t1\nuser 2\t2')
    await (await cell(5, 'name')).click()
    await p.keyboard.press('Control+v')
    await shows(5, 'name', 'user 1')
    await shows(6, 'age', '2')
    await p.keyboard.press('Control+z')
    await shows(6, 'name', 'user 6')
    // A value cut short in the list is copied whole.
    await (await cell(3, 'bio')).click()
    await p.keyboard.press('Control+c')
    await eventually(async () => assert.equal((await pasted(p)).length, 3000))
    // From the menu, for other programs. Then the same on plain http, where there is no clipboard object.
    for (const plain of [false, true]) {
      if (plain) {
        await p.addInitScript("Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined })")
        await p.reload()
        await ready()
      }
      await (await cell(3, 'bio')).click({ button: 'right' })
      await p.hover('.menu >> text=Copy as')
      await p.click('.menu >> text="JSON"')
      await p.waitForSelector('.toasts >> text=Copied 1 row')
      await eventually(async () => assert.deepEqual(JSON.parse(await pasted(p)), [{ bio: 'z'.repeat(3000) }]))
      await (await cell(2, 'name')).click({ button: 'right' })
      await p.click('.menu [role=menuitem]:has(span:text-is("Copy"))')
      await eventually(async () => assert.equal(await pasted(p), 'user 2'))
    }
    await done()
  })

  it('edits a long value whole', async () => {
    const { p, cell, ready, done, get } = await open('?table=users')
    await ready()
    await (await cell(3, 'bio')).click()
    await p.keyboard.press('Enter')
    await p.waitForSelector('.edit textarea')
    assert.equal((await p.inputValue('.edit textarea')).length, 3000)
    await p.keyboard.type('!')
    await p.keyboard.press('Control+Enter')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('text=Saved')
    assert.equal(get('select length(bio) n from users where id = 3').n, 3001)
    await done()
  })

  it('filters, searches, sorts, and keeps the tab', async () => {
    const { p, shows, ready, done, view } = await open('?table=users')
    await ready()
    await p.click('.tools >> text=Filter')
    await p.click('.menu >> text=age')
    await p.keyboard.type('7')
    await p.keyboard.press('Enter')
    await shows(2, 'name', 'user 97')
    await p.fill('[aria-label="Search rows"]', 'user 18')
    await shows(1, 'name', 'user 187')
    await p.fill('[aria-label="Search rows"]', '')
    await p.click('[aria-label="Remove the filter"]')
    await shows(2, 'name', 'user 2')
    await p.locator(`${view}.gh .gc`, { hasText: 'age' }).first().click()
    await p.locator(`${view}.gh .gc`, { hasText: 'age' }).first().click()
    await shows(1, 'age', '89')
    await p.click('.kind')
    await p.fill('[aria-label="Condition in SQL"]', 'age = 5 and id > 100')
    await p.keyboard.press('Enter')
    await shows(1, 'name', 'user 185')
    await p.reload()
    await ready()
    assert.equal(await p.textContent('.t[data-on]'), 'users')
    assert.match(p.url(), /table=main\.users/)
    await done()
  })

  it('keeps a number a number where the column has no type', async () => {
    const { p, cell, ready, done, get } = await open('?table=loose')
    await ready()
    for (const row of [1, 2]) {
      await (await cell(row, 'v')).dblclick()
      await p.keyboard.press('Control+a')
      await p.keyboard.type('42')
      await p.keyboard.press('Enter')
    }
    await p.keyboard.press('Control+s')
    await p.waitForSelector('.savebar', { state: 'detached' })
    assert.deepEqual([get('select typeof(v) t from loose where id = 1').t, get('select typeof(v) t from loose where id = 2').t], ['integer', 'text'])
    await done()
  })

  it('opens a short value in a box as large as its cell', async () => {
    const { p, cell, shows, ready, done, view } = await open('?table=users')
    await ready()
    const at = async (l: any) => { const b = await l.boundingBox(); return [b.x, b.y, b.width, b.height].map(Math.round) }
    const [x, y, w, h] = await at(await cell(2, 'name'))
    await (await cell(2, 'name')).dblclick()
    const box = p.locator(`${view}textarea.edit`)
    const near = (a: number[], b: number[]) => assert.ok(a.every((n, i) => Math.abs(n - b[i]!) <= 1), `${a} is not ${b}`)
    near(await at(box), [x!, y!, w!, h!])
    assert.deepEqual(await box.evaluate((e: any) => [e.selectionStart, e.selectionEnd]), [6, 6], 'nothing is selected, and the caret is at the end')
    // It gets wider for what is typed, and stays where it is.
    await p.keyboard.type(' with a much longer name than fits in here')
    const grown = await at(box)
    near([grown[0]!, grown[1]!, grown[3]!], [x!, y!, h!])
    assert.ok(grown[2]! > w!)
    await p.keyboard.press('Escape')
    await shows(2, 'name', 'user 2')
    await done()
  })

  it('goes through a table in pages', async () => {
    const { db, p, cell, shows, ready, done, view, get } = await open('?table=users')
    await ready()
    const at = (want: string) => eventually(async () => assert.equal(await p.textContent(`${view}footer .at`), want))
    const off = async (label: string) => p.locator(`${view}[aria-label="${label}"]`).isDisabled()
    await at('1-100 of 3,000')
    assert.deepEqual([await off('First page'), await off('Previous page'), await off('Next page')], [true, true, false])
    await p.click(`${view}[aria-label="Next page"]`)
    await at('101-200 of 3,000')
    await shows(1, 'name', 'user 101')
    await p.keyboard.press('Alt+PageDown')
    await at('201-300 of 3,000')
    await p.keyboard.press('Alt+PageUp')
    await at('101-200 of 3,000')
    await shows(1, 'name', 'user 101')
    // A save reads the same page again.
    await (await cell(1, 'name')).click()
    await p.keyboard.type('Edited')
    await p.keyboard.press('Enter')
    await p.keyboard.press('Control+s')
    await p.waitForSelector('text=Saved')
    await at('101-200 of 3,000')
    await shows(1, 'name', 'Edited')
    await p.click(`${view}[aria-label="Last page"]`)
    await at('2,901-3,000 of 3,000')
    await p.locator(`${view}.grid`).evaluate((g: HTMLElement) => { g.scrollTop = g.scrollHeight })
    await eventually(async () => assert.ok((await p.locator(`${view}.gw:not([hidden]) .gc`).allTextContents()).includes('user 3000')))
    assert.deepEqual([await off('Next page'), await off('Last page')], [true, true])
    // The last page is gone: the one before it is shown.
    db.exec('delete from users where id > 2900')
    await p.click(`${view}[aria-label="Reload"]`)
    await at('2,801-2,900 of 2,900')
    // Another size stays at the same rows, and is remembered.
    await p.click(`${view}footer .choose`)
    await p.click('.menu >> text="250"')
    await at('2,751-2,900 of 2,900')
    await p.reload()
    await ready()
    await at('1-250 of 2,900')
    // A smaller page than the one with the edit: the edit is not dropped for it.
    await p.locator(`${view}.grid`).evaluate((g: HTMLElement) => { g.scrollTop = 200 * 28 })
    await eventually(async () => (await cell(200, 'name')).click({ timeout: 500 }))
    await p.keyboard.type('Far down')
    await p.keyboard.press('Enter')
    await p.click(`${view}footer .choose`)
    await p.click('.menu >> text="50"')
    await p.waitForTimeout(200)
    assert.equal(await p.textContent(`${view}.savebar b`), '1')
    await p.keyboard.press('Control+s')
    await p.waitForSelector(`${view}.savebar`, { state: 'detached' })
    assert.deepEqual({ ...get('select id from users where name = \'Far down\'') }, { id: 200 })
    await at('1-50 of 2,900')
    await done()
  })

  it('scrolls to the end of the table when it is one long list', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.click(`${view}footer .choose`)
    await p.click('.menu >> text=All, as I scroll')
    await ready()
    await eventually(async () => {
      await p.locator(`${view}.grid`).evaluate((g: HTMLElement) => { g.scrollTop = g.scrollHeight })
      assert.match(await p.textContent(`${view}footer`), /3,000 of 3,000/)
    }, 8000)
    await eventually(async () => {
      await p.locator(`${view}.grid`).evaluate((g: HTMLElement) => { g.scrollTop = g.scrollHeight })
      assert.ok((await p.locator(`${view}.gw:not([hidden]) .gc`).allTextContents()).includes('user 3000'))
    })
    assert.ok((await p.locator('.gw').count()) < 80, 'only what is on screen exists')
    await done()
  })

  it('follows foreign keys both ways', async () => {
    const { p, cell, shows, ready, done, view } = await open('?table=posts')
    await ready()
    await (await cell(7, 'user_id')).click()
    await p.keyboard.press('Alt+Enter')
    await shows(1, 'name', 'user 7')
    await (await cell(1, 'name')).click()
    await p.keyboard.press('Space')
    await p.click(`${view}.inspect .to`)
    await shows(1, 'title', 'post 7')
    await done()
  })

  it('makes the row details wider, and walks the rows from there', async () => {
    const { p, cell, ready, done, view } = await open('?table=users')
    await ready()
    await (await cell(2, 'name')).click()
    await p.keyboard.press('Space')
    const pane = p.locator(`${view}.inspect`)
    const wide = async () => Math.round((await pane.boundingBox())!.width)
    assert.equal(await wide(), 300)
    const at = (await pane.boundingBox())!
    await p.mouse.move(at.x, at.y + 200)
    await p.mouse.down()
    await p.mouse.move(at.x - 120, at.y + 210, { steps: 4 })
    await p.mouse.up()
    assert.equal(await wide(), 420)
    await p.locator(`${view}.inspect header`, { hasText: 'Row 2' }).waitFor()
    await pane.getByLabel('Row below').click()
    await p.locator(`${view}.inspect header`, { hasText: 'Row 3' }).waitFor()
    await pane.getByLabel('Row above').click()
    await pane.getByLabel('Row above').click()
    await p.locator(`${view}.inspect header`, { hasText: 'Row 1' }).waitFor()
    assert.equal(await pane.getByLabel('Row above').isDisabled(), true)
    // Kept, and back to its usual width with two presses.
    await p.reload()
    await ready()
    assert.equal(await wide(), 420)
    await pane.locator('.size').dblclick({ position: { x: 5, y: 200 } })
    await eventually(async () => assert.equal(await wide(), 300))
    await pane.locator('.size').press('ArrowLeft')
    await eventually(async () => assert.equal(await wide(), 316))
    // The sidebar the same way.
    const side = p.locator('.side')
    const w = async () => Math.round((await side.boundingBox())!.width)
    await side.locator('.size').press('ArrowRight')
    await eventually(async () => assert.equal(await w(), 256))
    await side.locator('.size').dblclick({ position: { x: 5, y: 200 } })
    await eventually(async () => assert.equal(await w(), 240))
    await done()
  })

  it('edits in the row details', async () => {
    const { p, cell, shows, ready, done } = await open('?table=users')
    await ready()
    await (await cell(2, 'name')).click()
    await p.keyboard.press('Space')
    const f = p.locator('.inspect .f', { hasText: 'age' }).locator('textarea')
    await f.fill('77')
    await f.blur()
    await shows(2, 'age', '77')
    assert.match(await p.locator('.inspect .f', { hasText: 'meta' }).locator('textarea').inputValue(), /\n {2}"n": 2\n/)
    assert.equal(await p.locator('.inspect .f', { hasText: 'twice' }).locator('textarea').getAttribute('readonly'), '')
    // Drawn again halfway through a word: the word stays.
    await f.fill('5')
    await p.evaluate(() => (document.querySelector('.view:not([hidden]) [aria-label="Reload"], .view:not([hidden]) [aria-label^="Reload"]') as HTMLElement).click())
    await p.waitForTimeout(150)
    assert.equal(await f.inputValue(), '5')
    // Typed, and then another row clicked: it belongs to the row it was typed in.
    await f.fill('78')
    await (await cell(4, 'name')).click()
    await shows(2, 'age', '78')
    await eventually(async () => assert.equal(await f.inputValue(), await (await cell(4, 'age')).textContent()))
    assert.notEqual(await f.inputValue(), '78')
    await done()
  })

  it('runs SQL: one, all, errors, history', async () => {
    const { p, ready, done, view, get } = await open('?table=users')
    await ready()
    await p.keyboard.press('Alt+n')
    await p.keyboard.type('select 42')
    const ed = await sqlOf(p, view)
    assert.equal(await textOf(ed), 'select 42')
    await fillSql(p, ed, 'select name from users where id = 1;\n\nselect count(*) as n from posts;')
    await ed.press('Control+Enter')
    await eventually(async () => assert.equal(await p.locator(`${view}.gw[aria-rowindex="1"] .gc`).first().textContent(), '50'))
    await ed.press('Control+Shift+Enter')
    await p.click(`${view}.choose:has-text("Result")`)
    await p.click('.menu >> text=1. select name')
    await eventually(async () => assert.equal(await p.locator(`${view}.gw[aria-rowindex="1"] .gc`).first().textContent(), 'user 1'))
    await fillSql(p, ed, 'selec 1')
    await ed.press('Control+Enter')
    await p.waitForSelector('.note.bad')
    assert.match(await p.textContent(`${view}.note.bad`), /syntax/)
    assert.equal(await p.textContent(`${view}.cm-content .bad`), 'selec', 'the word it means is marked')
    await fillSql(p, ed, "insert into nokey values ('from the console')")
    await ed.press('Control+Enter')
    await p.waitForSelector('text=1 row changed')
    assert.equal(get('select count(*) n from nokey').n, 2)
    await p.click('[aria-label="Saved and earlier queries"]')
    await p.click('.menu >> text=select name from users')
    assert.match(await textOf(ed), /^select name/)
    await done()
  })

  it('draws a result as a chart', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    await p.keyboard.press('Alt+KeyN')
    const run = async (sql: string) => {
      await (await sqlOf(p)).click()
      await p.keyboard.press('Control+KeyA')
      await p.keyboard.insertText(sql)
      await p.keyboard.press('Control+Enter')
    }
    await run("select '2026-01-0' || age as day, count(*) as people, id from users where age between 1 and 9 group by age order by 1 desc")
    await p.click('[role=tab]:has-text("Chart")')
    await p.waitForSelector('.chart svg .ln', { state: 'attached' })
    const box = await p.locator('.chart .line').boundingBox()
    await rest(p, box.x + 53, box.y + 50, async () => assert.match((await p.locator('.chart .tip').allTextContents()).join(), /2026-01-0134/))
    await run("select name, age - 3 as score from users where id < 7")
    await p.waitForSelector('.chart .bars')
    assert.deepEqual(await p.locator('.chart .bars b').allTextContents(), ['-2', '-1', '0', '1', '2', '3'])
    // Two series, piled up, with their names.
    await run("select '2026-0' || (1 + id % 3) as month, vip, count(*) as people from (select id, id % 2 as v, case id % 2 when 0 then 'yes' else 'no' end as vip from users) group by 1, 2")
    await p.click('.chart .choose:has-text("Not split")')
    await p.click('.menu >> text=vip')
    assert.deepEqual((await p.locator('.chart .legend li').allTextContents()).sort(), ['no', 'yes'])
    await p.click('.chart [aria-label=Columns]')
    assert.equal(await p.locator('.chart .line path[style*=fill]').count(), 6)
    // One column can't be drawn.
    await run('select name from users limit 3')
    await p.waitForSelector('footer:has-text("3 rows")')
    assert.equal(await p.locator('.chart').count(), 0)
    await done()
  })

  // The others share one clipboard, and the test above has it.
  it('copies when it is allowed to', { skip: kind !== 'webkit' }, async () => {
    const { p, cell, ready, done } = await open('?table=users')
    const copy = async (column: string) => {
      await ready()
      await (await cell(3, column)).click({ button: 'right' })
      await p.hover('.menu >> text=Copy as')
      await p.click('.menu >> text="JSON"')
      await p.waitForSelector('.toasts >> text=/Copied 1 row|Not copied/')
      assert.equal(await p.locator('.toasts .bad').count(), 0)
    }
    await copy('bio')
    await p.addInitScript("Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined })")
    await p.reload()
    // Not the long value: Safari on plain http won't copy what had to be fetched.
    await copy('name')
    await done()
  })

  it('moves between tabs with the keyboard', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    await p.click('.side nav >> text=posts')
    const tab = p.locator('.tabs [role=tab][aria-selected=true]')
    await eventually(async () => assert.match(await tab.textContent(), /posts/))
    // Opened with the mouse, a table gets the keyboard. Only then on to the tabs.
    await eventually(async () => assert.equal(await p.evaluate('document.activeElement.role'), 'grid'))
    await tab.focus()
    await p.keyboard.press('ArrowLeft')
    await eventually(async () => assert.match(await tab.textContent(), /users/))
    await p.keyboard.press('End')
    await eventually(async () => assert.match(await p.evaluate('document.activeElement.textContent'), /posts/))
    await p.keyboard.press('Delete')
    await eventually(async () => assert.equal(await p.locator('.tabs [role=tab]').count(), 1))
    await done()
  })

  it('keeps what is typed while the editor is still on its way', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    let go = () => {}
    const held = new Promise<void>((r) => { go = r })
    await p.route(/studio-code-/, async (r: any) => { await held; await r.continue() })
    await p.keyboard.press('Alt+n')
    await p.waitForSelector(`${view}.ed textarea`)
    await p.keyboard.type('select 42 as n')
    for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowLeft')
    go()
    const ed = await sqlOf(p, view)
    assert.equal(await textOf(ed), 'select 42 as n')
    await p.keyboard.type('0')
    assert.equal(await textOf(ed), 'select 420 as n', 'the caret stays where it was')
    await ed.press('Control+Enter')
    await eventually(async () => assert.equal(await p.locator(`${view}.gw[aria-rowindex="1"] .gc`).first().textContent(), '420'))
    await done()
  })

  it('opens a table from its name in SQL', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.keyboard.press('Alt+n')
    const ed = await sqlOf(p, view)
    await fillSql(p, ed, 'select * from posts')
    const box = (await p.locator(`${view}.cm-line`).boundingBox())!
    const wide = await p.locator(`${view}.cm-line`).evaluate((e: any) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().width })
    await p.mouse.click(box.x + wide - 4, box.y + 9, { modifiers: ['Control'] })
    await p.keyboard.down('Control')
    await p.mouse.click(box.x + wide - 4, box.y + 9)
    await p.keyboard.up('Control')
    await p.waitForSelector('.t[data-on]:has-text("posts")')
    await done()
  })

  it('shows the row a key points at, a value and a row as JSON under the rows', async () => {
    const { p, ready, done, cell, view } = await open('?table=posts')
    await ready()
    await (await cell(4, 'user_id')).click()
    await p.click(`${view}[aria-label="Show the row this points at"]`)
    const peek = p.locator(`${view}.peek`)
    const first = (n: number) => peek.locator('.gw[aria-rowindex="1"] .gc').nth(n).textContent()
    await eventually(async () => assert.deepEqual([await peek.locator('header b').textContent(), await first(1)], ['users', 'user 4']))
    // It goes along with the selection.
    await p.keyboard.press('ArrowDown')
    await eventually(async () => assert.equal(await first(1), 'user 5'))
    await p.keyboard.press('Control+e')
    await eventually(async () => assert.equal(await peek.locator('pre').textContent(), '5'))
    await p.keyboard.press('Alt+KeyJ')
    await eventually(async () => assert.match((await peek.locator('.jtree').textContent())!, /title: "post 5"/))
    await p.keyboard.press('Escape')
    await peek.waitFor({ state: 'detached' })
    // With the key held, the click goes there.
    await p.keyboard.down('Control')
    await (await cell(3, 'user_id')).click()
    await p.keyboard.up('Control')
    await p.waitForSelector('.t[data-on]:has-text("users")')
    await eventually(async () => assert.equal(await (await cell(1, 'name')).textContent(), 'user 3'))
    // Back to where one was, and forward.
    await p.click('[aria-label="Back"]')
    await p.waitForSelector('.t[data-on]:has-text("posts")')
    await p.click('[aria-label="Forward"]')
    await p.waitForSelector('.t[data-on]:has-text("users")')
    await done()
  })

  it('shows rows as JSON that folds', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.click(`${view}[role=tab]:has-text("JSON")`)
    const tree = p.locator(`${view}.jtree`)
    assert.match((await tree.textContent())!, /name: "user 1".*meta: \{ n: 1 \}/s)
    await p.click(`${view}.json [aria-label="Expand all"]`)
    assert.match((await tree.textContent())!, /meta: \{n: 1\}/)
    await p.click(`${view}.json [aria-label="Collapse all"]`)
    assert.equal((await tree.textContent())!, '[ 100 items ]')
    await tree.locator('button').click()
    assert.equal(await tree.locator('> button').count(), 101)
    await done()
  })

  it('keeps a pinned column in view, and works on it', async () => {
    const { p, ready, done, cell, view } = await open('?table=users', undefined, { viewport: { width: 760, height: 600 } })
    await ready()
    const name = p.locator(`${view}.gh .gc:has(b:text-is("name"))`)
    await name.click({ button: 'right' })
    await p.click('.menu >> text=Pin to the left')
    const pinned = p.locator(`${view}.gn .gc`, { hasText: /^user 2$/ })
    const at = (await pinned.boundingBox())!.x
    await p.locator(`${view}.grid`).evaluate((e: any) => { e.scrollLeft = 300 })
    await eventually(async () => assert.equal((await pinned.boundingBox())!.x, at))
    await pinned.click()
    await p.keyboard.press('Enter')
    const box = (await p.locator(`${view}textarea.edit`).boundingBox())!
    assert.ok(Math.abs(box.x - at) < 1, 'it is edited where it stands')
    await p.keyboard.press('Control+KeyA')
    await p.keyboard.type('Pinned')
    await p.keyboard.press('Enter')
    await p.waitForSelector(`${view}.gn .gc.s-e:has-text("Pinned")`)
    // The next column is the first that scrolls, and it comes out from under this one.
    await p.keyboard.press('Home')
    await p.keyboard.press('ArrowRight')
    // Scrolled back by the key, and drawn in a frame after it.
    const id = await eventually(async () => (await (await cell(3, 'id')).boundingBox())!)
    assert.ok(id.x >= at + (await pinned.or(p.locator(`${view}.gn .gc`).first()).first().boundingBox())!.width - 1, 'not hidden under it')
    await p.reload()
    await ready()
    assert.equal(await p.locator(`${view}.gh .gn .gc b`).textContent(), 'name', 'still pinned')
    await done()
  })

  it('searches through a bridge that only takes conditions', async () => {
    const { p, ready, done, view, shows } = await open('?table=posts')
    await ready()
    const wheres: string[] = []
    await p.route(/api\/(info|rows)/, async (r: any) => {
      if (/rows/.test(r.request().url())) { const b = r.request().postDataJSON(); assert.equal(b.search, undefined); wheres.push(b.where ?? ''); return r.continue() }
      const a = await r.fetch()
      const info = await a.json()
      await r.fulfill({ response: a, json: { ...info, features: info.features.filter((f: string) => f !== 'filters') } })
    })
    await p.reload()
    await ready()
    await p.fill(`${view}[aria-label="Search rows"]`, "ST 4_'")
    await p.waitForSelector(`${view}.note >> text=Nothing matches.`)
    await p.fill(`${view}[aria-label="Search rows"]`, 'ST 42')
    await shows(1, 'title', 'post 42')
    assert.match(wheres.at(-1)!, /LOWER\(CAST\("title" AS TEXT\)\) LIKE '%st 42%'/)
    await done()
  })

  it('says a thing once, folds the others behind, and waits for the pointer', async () => {
    const { p, ready, done, cell, view } = await open('?table=users', { auth: false }, chromium ? { permissions: ['clipboard-write'] } : {})
    await ready()
    const all = p.locator('.toasts > div:not(.gone)')
    await (await cell(1, 'name')).click()
    for (let i = 0; i < 3; i++) { await p.keyboard.press('Control+Backspace'); await p.waitForTimeout(60) }
    await eventually(async () => assert.equal(await all.count(), 1))
    await (await cell(3, 'name')).hover()
    await p.click(`${view}.gl.cp`)
    await p.click(`${view}.gl.cp`)
    await eventually(async () => assert.equal(await all.count(), 2))
    const tops = async () => (await all.evaluateAll((x: any[]) => x.map((e) => e.getBoundingClientRect().top))) as number[]
    await eventually(async () => { const [a, b] = await tops(); assert.ok(b! > a! - 20 && b! < a! + 10, `folded: ${a} ${b}`) })
    const at = (await all.first().boundingBox())!
    await rest(p, at.x + 12, at.y + 12, async () => { const [a, b] = await tops(); assert.ok(b! < a! - 30, `open: ${a} ${b}`) })
    // A press leaves it where it is, and one that pulls takes it along.
    const lies = async () => { const b = (await all.first().boundingBox())!; return [b.x, b.y, b.width, b.height].map(Math.round) }
    const before = await lies()
    await p.mouse.down()
    assert.deepEqual(await lies(), before, 'pressed')
    const q = (await all.first().boundingBox())!
    await p.mouse.move(q.x + 42, q.y + 12, { steps: 3 })
    await eventually(async () => { const by = await lies(); assert.ok(by[0]! > before[0]! + 10 && by[0]! < before[0]! + 45 && by[1] === before[1] && by[2] === before[2] && by[3] === before[3], `pulled: ${before} ${by}`) })
    await p.mouse.move(q.x + 12, q.y + 12, { steps: 3 })
    await p.mouse.up()
    await eventually(async () => assert.deepEqual(await lies(), before))
    await p.waitForTimeout(3600)
    assert.equal(await all.count(), 2, 'they stay under the pointer')
    await all.last().getByLabel('Dismiss').click()
    await eventually(async () => assert.equal(await all.count(), 1))
    await p.mouse.move(400, 300)
    await eventually(async () => assert.equal(await p.locator('.toasts > div').count(), 0), 5000)
    await done()
  })

  it('opens a short value that can only be read in its cell, and unfolds a long one', async () => {
    const { p, ready, done, cell, view } = await open('?table=users', { auth: false })
    await ready()
    const c = await cell(2, 'name')
    const at = (await c.boundingBox())!
    await c.dblclick()
    const box = p.locator(`${view}textarea.edit`)
    const is = (await box.boundingBox())!
    assert.ok(Math.abs(is.x - at.x) < 1 && Math.abs(is.y - at.y) < 1 && Math.abs(is.width - at.width) < 1, 'it is the cell')
    assert.equal(await box.evaluate((e: any) => e.value.slice(e.selectionStart, e.selectionEnd)), 'user 2')
    await p.keyboard.press('Escape')
    await (await cell(3, 'bio')).dblclick()
    await p.waitForSelector(`${view}.edit.long textarea`)
    assert.equal(await p.locator(`${view}.edit.long button`).allTextContents().then((t: string[]) => t.join()), 'Copy,Close')
    await done()
  })

  it('has menus inside its menu, for the mouse and the keyboard', async () => {
    const { p, ready, done, cell, view } = await open('?table=users')
    await ready()
    await (await cell(2, 'name')).click({ button: 'right' })
    await p.hover('.menu >> text=Change text')
    await p.click('.menu >> text=Upper case')
    await eventually(async () => assert.equal(await (await cell(2, 'name')).textContent(), 'USER 2'))
    await (await cell(3, 'name')).click({ button: 'right' })
    await p.locator('.menu >> text=Filter').focus()
    await p.locator('.menu [role=menuitem]:has-text("Filter")').focus()
    await p.keyboard.press('ArrowRight')
    await p.waitForSelector('.menu >> text=Only this name')
    await p.keyboard.press('ArrowLeft')
    await p.waitForSelector('.menu >> text=Only this name', { state: 'detached' })
    await p.keyboard.press('Escape')
    assert.equal(await p.locator('.menu').count(), 0)
    assert.equal(await p.locator(`${view}.savebar b`).textContent(), '1')
    await done()
  })

  it('shows the columns of a table in the sidebar, and opens one behind', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    const posts = p.locator('.side nav > button', { hasText: 'posts' })
    await posts.hover()
    await posts.locator('.fold').click()
    assert.deepEqual(await p.locator('.side .cols li span').allTextContents(), ['id', 'user_id', 'title'])
    await posts.click({ modifiers: ['Control'] })
    await p.waitForSelector('.t:not([data-on]):has-text("posts")')
    assert.equal(await p.locator('.t[data-on]').textContent(), 'users')
    await done()
  })

  it('asks for the rows of the table under the pointer, once, and keeps the keys pressed before they are here', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    const asked: string[] = []
    p.on('request', (r: any) => { if (r.url().endsWith('/api/rows')) asked.push(r.postDataJSON().table) })
    const posts = (await p.locator('.side nav >> text=posts').boundingBox())!
    await rest(p, posts.x + 5, posts.y + 5, () => assert.deepEqual(asked, ['posts']))
    await p.click('.side nav >> text=posts')
    await ready()
    assert.deepEqual(asked, ['posts'], 'the press uses the answer that is here')
    await p.route('**/api/rows', async (r: any) => { await new Promise((x) => setTimeout(x, 300)); await r.continue() })
    await p.evaluate(() => (document.querySelector('.side nav button[data-id="t:main.pairs"]') as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    // The new one: the one before it had the keys until now.
    await eventually(async () => assert.match(await p.evaluate(() => document.activeElement?.closest('.grid')?.getAttribute('aria-label') ?? ''), /pairs/))
    await p.keyboard.press('ArrowDown')
    await p.keyboard.press('ArrowRight')
    await p.waitForSelector(`${view}.gf:not([hidden])`)
    await done()
  })

  it('makes the sidebar wider under the pointer, and puts it away when pushed in', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    const width = () => p.evaluate(() => Math.round(document.querySelector('.side')!.getBoundingClientRect().width))
    const drag = async (to: number) => {
      const b = (await p.locator('.side .size').boundingBox())!
      await p.mouse.move(b.x + b.width / 2, 300)
      await p.mouse.down()
      await p.mouse.move(to, 300, { steps: 5 })
      await p.mouse.up()
    }
    await drag(330)
    assert.equal(await width(), 330)
    await drag(20)
    assert.equal(await width(), 0)
    await p.keyboard.press('Control+b')
    assert.equal(await width(), 330, 'as wide as it was')
    await p.reload()
    await ready()
    assert.equal(await width(), 330)
    await done()
  })

  it('goes on selecting past the edge, and says when the server is away and when it is back', async () => {
    const { p, ready, view, cell } = await open('?table=users')
    await ready()
    const b = (await (await cell(3, 'name')).boundingBox())!
    await p.mouse.move(b.x + 10, b.y + 10)
    await p.mouse.down()
    const g = (await p.locator(`${view}.grid`).boundingBox())!
    // Below the grid and still in the window: outside of it Firefox gives Playwright another position.
    await p.mouse.move(b.x + 10, g.y + g.height + 15, { steps: 3 })
    await eventually(async () => assert.ok(await p.evaluate((s: string) => document.querySelector(s)!.scrollTop > 200, `${view}.grid`)))
    await p.mouse.up()
    assert.match(await p.textContent(`${view}footer`), /cells/)
    // The first knock gets no answer at all.
    let lost = 0
    await p.route('**/api/*', (r: any) => (r.request().url().endsWith('/info') && !lost++ ? undefined : r.abort()))
    await p.click(`${view}[aria-label=Reload], ${view}[title^=Reload]`)
    await p.waitForSelector('text=Reconnecting')
    await eventually(() => assert.equal(lost, 1))
    await p.unroute('**/api/*')
    await p.waitForSelector('text=Reconnecting', { state: 'detached', timeout: 12_000 })
    await ready()
    // Cached cells stay visible until the retry returns and clears the error.
    await p.locator(`${view}.note.bad`).waitFor({ state: 'detached', timeout: 3000 })
    await p.context().close()
  })

  it('completes names in SQL', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.keyboard.press('Alt+n')
    const ed = await sqlOf(p, view)
    await ed.focus()
    await p.keyboard.type('select u. from users u')
    for (let i = 0; i < ' from users u'.length; i++) await p.keyboard.press('ArrowLeft')
    await p.keyboard.type('na')
    await p.waitForSelector('.cm-tooltip-autocomplete')
    // Its names stand right under the word they are for.
    const [list, text] = [(await p.locator('.cm-tooltip-autocomplete li').first().boundingBox())!, (await p.locator(`${view}.cm-content`).boundingBox())!]
    assert.ok(list.y > text.y && list.y < text.y + 60 && list.x >= text.x && list.x < text.x + 200, JSON.stringify([list, text]))
    await p.keyboard.press('Tab')
    assert.equal(await textOf(ed), 'select u.name from users u')
    // WebKit without a window can't undo, not even typing.
    if (kind !== 'webkit') {
      await p.keyboard.press('Control+z')
      assert.equal(await textOf(ed), 'select u.na from users u')
    }
    await done()
  })

  it('exports every row', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    await p.click('[aria-label="Export and import"]')
    const [file] = await Promise.all([p.waitForEvent('download'), p.click('.menu >> text=CSV')])
    const { readFileSync } = await import('node:fs')
    const csv = readFileSync(await file.path(), 'utf8')
    assert.equal(file.suggestedFilename(), 'users.csv')
    assert.equal(csv.trim().split('\n').length, 3001)
    assert.match(csv, /^2,user 2,2,0,"bio, ""2""","\{""n"":2\}",4$/m)
    assert.match(csv, /z{3000}/, 'long values are whole')
    await done()
  })

  it('imports CSV and JSON', async () => {
    const { p, ready, done, get } = await open('?table=users')
    await ready()
    const give = async (name: string, body: string) => {
      await p.click(`[aria-label="Export and import"]:visible`)
      const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.click('.menu >> text=Import CSV or JSON')])
      await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(body) })
      await p.waitForSelector('dialog.import')
    }
    const rows = Array.from({ length: 2500 }, (_, i) => `"new, ${i}",${i % 80},${i % 2 ? 'yes' : 'no'},${i === 0 ? '""' : ''}`)
    await give('people.csv', `\ufeffName;AGE;vip;bio\r\n${rows.join('\r\n').replaceAll(',yes,', ';yes;').replaceAll(',no,', ';no;').replace(/",(\d+);/g, '";$1;')}\r\n`)
    assert.match(await p.textContent('dialog.import'), /people\.csv, 2,500 rows/)
    await p.click('dialog.import .main')
    await p.waitForSelector('text=Imported 2,500 rows')
    assert.deepEqual({ ...get("select count(*) n, sum(vip) v, sum(bio is null) b from users where name like 'new, %'") }, { n: 2500, v: 1250, b: 2499 })
    await eventually(async () => assert.match(await p.textContent('.view:not([hidden]) footer'), /5,500/))
    // Wide rows go in smaller parts, in order.
    await give('wide.csv', `name,bio\n${Array.from({ length: 300 }, (_, i) => `wide ${i},${'w'.repeat(9000)}`).join('\n')}\n`)
    const sent: number[] = []
    p.on('request', (r: any) => /api\/save$/.test(r.url()) && sent.push(r.postData().length))
    await p.click('dialog.import .main')
    await p.waitForSelector('text=Imported 300 rows')
    assert.ok(sent.length === 4 && sent.every((n) => n < 1_000_000), String(sent))
    assert.equal(get("select sum(length(bio)) n from users where name like 'wide %'").n, 2_700_000)
    await give('more.json', JSON.stringify([{ name: 'json one', meta: { a: [1] }, extra: 1 }, { name: 'json two', age: 4 }]))
    await p.click('dialog.import .main')
    await p.waitForSelector('text=Imported 2 rows')
    assert.deepEqual({ ...get("select meta, age from users where name = 'json one'") }, { meta: '{"a":[1]}', age: null })
    // A name is required, so nothing of this goes in.
    await give('bad.json', '[{"id":90001,"name":"fine"},{"id":1,"name":"taken"}]')
    await p.click('dialog.import .main')
    await p.waitForSelector('text=Nothing was imported')
    assert.equal(get('select count(*) n from users where id = 90001').n, 0)
    await done()
  })

  it('shows what can not be edited, and why', async () => {
    const a = await open('?table=nokey')
    await a.ready()
    assert.match(await a.p.getAttribute(`${a.view}footer .ro`, 'title'), /No primary key/)
    await (await a.cell(1, 'v')).click()
    await a.p.keyboard.press('Delete')
    await a.shows(1, 'v', 'x')
    await a.done()
    const b = await open('?table=users', { auth: false })
    await b.ready()
    assert.match(await b.p.textContent(`${b.view}footer`), /Read-only/)
    assert.equal(await b.p.locator('text=Read-only').count(), 1, 'said once')
    // The sidebar ends in line with the footer.
    const mid = (q: string) => b.p.locator(q).evaluate((e: Element) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2 })
    const [side, foot] = [await mid('.side .foot [aria-label=Settings]'), await mid(`${b.view}footer .ro`)]
    assert.ok(Math.abs(side - foot) <= 1, `${side} and ${foot}`)
    assert.equal(await b.p.locator('[title="Add a row"]').count(), 0)
    await b.done()
  })

  it('has a diagram, a structure view and an empty state', async () => {
    const { p, ready, done, view } = await open('?table=users')
    await ready()
    await p.click('text=Structure')
    assert.match(await p.textContent('.structure'), /posts/)
    await p.click('.acts >> text=Diagram')
    assert.equal(await p.locator(`${view}.node`).count(), 6)
    assert.equal(await p.locator(`${view}.world > svg > g`).count(), 1, 'one line, for the one foreign key')
    // One press picks a table and says what it is linked to; the button on it, a second press or Enter opens it.
    const posts = p.locator(`${view}.node`, { hasText: 'posts' })
    await posts.click()
    assert.match(await p.textContent(`${view}.picked`), /posts1 linked/)
    assert.equal(await p.locator(`${view}.node.aside`).count(), 4)
    assert.equal(await p.locator(`${view}path.on`).count(), 1)
    await p.keyboard.press('Escape')
    assert.equal(await p.locator(`${view}.picked`).count(), 0)
    // It moves with the pointer and comes to rest on the grid.
    const box = async () => (await posts.boundingBox())!
    const a = await box()
    await p.mouse.move(a.x + 40, a.y + 10)
    await p.mouse.down()
    await p.mouse.move(a.x + 103, a.y + 51, { steps: 4 })
    await p.mouse.up()
    await eventually(async () => assert.ok(/translate\((-?\d+)px, ?(-?\d+)px\)/.exec(await posts.getAttribute('style'))!.slice(1).every((n) => Number(n) % 8 === 0)))
    assert.ok((await box()).x > a.x + 40)
    await p.click(`${view}.zoom >> text=Arrange`)
    await eventually(async () => assert.ok(Math.abs((await box()).x - a.x) < 1.5))
    await posts.dblclick()
    await ready()
    await p.click('.side nav >> text=empty')
    await p.waitForSelector('text=No rows yet.')
    await done()
  })

  it('explains the database in a tab', async () => {
    const { p, ready, done, view } = await open('?table=users', { auth: false, write: true, about: 'All of `it`.', notes: { users: 'People <b>here</b>.', 'users.age': 'In **years**.' } })
    await ready()
    await p.click('.acts >> text=Reference')
    assert.equal(await p.textContent(`${view}.first .text`), 'All of it.')
    const users = `${view}[data-id="t:main.users"] `
    // From the toolbar to a table: its name is at the top, wherever the ones above it end.
    await p.click(`${view}.jump`)
    await p.keyboard.type('users')
    await p.keyboard.press('Enter')
    const top = (id: string) => p.evaluate((id: string) => { const b = document.querySelector('.book')!; return Math.round(b.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect().top - b.getBoundingClientRect().top) }, id)
    await eventually(async () => assert.ok(Math.abs((await top('t:main.users')) - 1) <= 1, String(await top('t:main.users'))))
    assert.equal(await p.textContent(`${users}.says > .text`), 'People <b>here</b>.')
    const columns = (await p.locator(`${users}.columns > li`).allTextContents()) as string[]
    assert.equal(columns.length, 7)
    assert.deepEqual([columns[0], columns[1], columns[2], columns[6]], ['idintegerprimary key', 'nametextrequired', 'ageintnullableIn years.', 'twiceintnullablecomputed'])
    assert.match(columns[3]!, /default 0$/)
    assert.equal(await p.textContent(`${users}.more`), 'posts.user_id')
    // What it runs is what it shows.
    await p.click(`${users}>> text=Run`)
    const rows = async () => JSON.parse(await p.textContent(`${users}.ex + .ex pre`))
    await eventually(async () => assert.equal((await rows()).length, 10))
    assert.deepEqual((await rows())[1], { id: 2, name: 'user 2', age: 2, vip: 0, bio: 'bio, "2"', meta: { n: 2 }, twice: 4 })
    // Another client is kept for every table, and for the next visit.
    await p.click(`${users}.choose`)
    await p.click('.menu >> text=Drizzle')
    await p.click(`${users}>> text=Insert`)
    assert.match(await p.textContent(`${users}pre`), /\.insert\(users\)\n  \.values\(\{ name: 'Ada Lovelace' \}\)/)
    await p.click(`${users}>> text=Open in the console`)
    assert.match(await p.inputValue(`${view}textarea`), /^insert into users \(name\)/)
    await p.click('.strip >> text=Reference')
    await p.click(`${users}.more >> text=posts.user_id`)
    await eventually(async () => assert.equal(await p.textContent(`${view}.jump`), 'posts'))
    assert.match(await p.textContent(`${view}[data-id="t:main.posts"] pre`), /from\(posts\)/)
    await p.hover(`${view}[data-id="t:main.posts"]`)
    await p.click(`${view}[data-id="t:main.posts"] >> text=Open`)
    await ready()
    assert.equal(await p.textContent('.strip [aria-selected=true]'), 'posts')
    await done()
  })

  it('fits a phone', async () => {
    const { p, cell, ready, done, view } = await open('?table=users', { auth: false }, { viewport: { width: 390, height: 760 }, hasTouch: true, ...(kind !== 'firefox' && { isMobile: true }) })
    await ready()
    const inside = async (what: string) => {
      const out = await p.evaluate(() => [...document.querySelectorAll<HTMLElement>('.sk button, .sk input')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.right > innerWidth + 1 && !e.closest('.strip, .find-rows, .grid, .dress nav, .view[hidden]') }).map((e) => e.getAttribute('aria-label') ?? e.textContent))
      assert.deepEqual(out, [], `off the edge ${what}`)
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)
    }
    await inside('of the rows')
    const side = p.locator('.side')
    const toggle = p.locator('.tabs [aria-label*="sidebar"]')
    assert.equal(await side.isVisible(), false)
    await toggle.click()
    await eventually(async () => assert.equal((await side.boundingBox())!.x, 0))
    // Beside it, a press puts it away. So does a table that is picked.
    await p.mouse.click(375, 400)
    await eventually(async () => assert.equal(await side.isVisible(), false))
    await toggle.click()
    await p.locator('.side nav button', { hasText: 'posts' }).click()
    await eventually(async () => assert.equal(await side.isVisible(), false))
    await ready()
    // One press that lasts asks for the menu, once.
    const hold = async (l: any) => {
      await l.evaluate((e: HTMLElement) => { const b = e.getBoundingClientRect(); e.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true, clientX: b.x + 20, clientY: b.y + 8 })) })
      await p.locator('.menu').first().waitFor()
      await l.evaluate((e: HTMLElement) => e.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', isPrimary: true })))
    }
    await hold(await cell(2, 'user_id'))
    await p.locator('.menu [role=menuitem]', { hasText: 'Row details' }).click()
    const row = p.locator(`${view}.inspect`)
    assert.equal(Math.round((await row.boundingBox())!.width), 390)
    await inside('of the row')
    await row.getByLabel('Close').click()
    await p.locator(`${view}[aria-label=More]`).click()
    await p.locator('.menu [role=menuitem]', { hasText: 'Columns' }).click()
    await p.locator('.menu [role=menuitemcheckbox]', { hasText: 'title' }).click()
    await eventually(async () => assert.deepEqual(await p.locator(`${view}.gh .gc b`).allTextContents(), ['id', 'user_id']))
    await p.keyboard.press('Escape')
    // A window that was narrow for a while changes nothing about a wide one.
    await p.setViewportSize({ width: 1280, height: 760 })
    await eventually(async () => assert.equal(await side.isVisible(), true))
    assert.equal(await row.count(), 0)
    await done()
  })

  it('takes two taps, and two fingers', { skip: !chromium }, async () => {
    const { p, cell, ready, done, view } = await open('?table=users', undefined, { viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true })
    await ready()
    const name = await cell(2, 'name')
    await name.tap()
    await name.tap()
    assert.equal(await p.locator(`${view}.edit`).inputValue(), 'user 2')
    await p.keyboard.press('Escape')
    await p.tap('.tabs [aria-label*="sidebar"]')
    await p.locator('.side .acts button', { hasText: 'Diagram' }).tap()
    await p.waitForSelector(`${view}.node`)
    const cdp = await p.context().newCDPSession(p)
    const fingers = (type: string, by?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: by === undefined ? [] : [{ x: 190 - by, y: 400, id: 0 }, { x: 200 + by, y: 400, id: 1 }] })
    const size = async () => parseInt(await p.locator(`${view}.zoom .num`).textContent())
    // The diagram fits itself once it knows its size, and a pinch before that is undone.
    let was = 0
    await eventually(async () => {
      const before = await size()
      await p.waitForTimeout(150)
      assert.equal((was = await size()), before)
    })
    await fingers('touchStart', 40)
    for (const by of [50, 60, 75]) await fingers('touchMove', by)
    await fingers('touchEnd')
    await eventually(async () => assert.ok(Math.abs((await size()) / was - 160 / 90) < 0.15, `${was} to ${await size()}`))
    await done()
  })

  it('is a page of its own as a reference', async () => {
    const { db, p, done } = await open('?table=posts', { reference: true, auth: false, data: true, notes: { users: '<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](https://example.com/)' } })
    db.exec('begin;' + Array.from({ length: 300 }, (_, i) => `create table t${String(i).padStart(3, '0')} (id integer primary key, ${Array.from({ length: i % 12 }, (_, n) => `c${n} text`).join(', ') || 'v text'});`).join('') + 'commit')
    await p.reload()
    const now = (want: string) => eventually(async () => assert.deepEqual([await p.textContent('.jump'), await p.textContent('.side nav [aria-current]')], [want, want === 'posts' ? 'posts50' : `${want}0`]))
    await now('posts')
    assert.equal(await p.locator('.tabs, .side >> text=SQL console').count(), 0)
    // Far down, past sections that were never drawn, and to the last one.
    for (const name of ['t150', 't299', 't004']) {
      await p.click(`.side nav >> text=${name}`)
      await now(name)
      await eventually(async () => {
        const gap = await p.evaluate((id: string) => { const b = document.querySelector('.book')!; return b.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect().top - b.getBoundingClientRect().top }, `t:main.${name}`)
        assert.ok(Math.abs(gap) <= 1.5, `${name} is ${gap} from the top`)
      })
      assert.match(p.url(), new RegExp(`table=main.${name}$`))
    }
    const drawn = await p.locator('.book > section:has(h2)').count()
    assert.ok(drawn < 60, `${drawn} of 300 drawn`)
    await p.reload()
    await now('t004')
    // By hand the sidebar follows.
    await p.focus('.book')
    await p.keyboard.press('Home')
    await eventually(async () => assert.equal(await p.textContent('.side .acts [aria-current]'), 'Overview'))
    await p.keyboard.press('Control+KeyK')
    await p.keyboard.type('users')
    await p.keyboard.press('Enter')
    await eventually(async () => assert.equal(await p.textContent('.jump'), 'users'))
    assert.deepEqual(await p.locator('[data-id="t:main.users"] .text a').evaluateAll((a: HTMLAnchorElement[]) => a.map((x) => x.href)), ['https://example.com/'])
    await p.click('.acts >> text=Diagram')
    await p.waitForSelector('.diagram .node')
    // 306 tables on the screen for the first time: WebKit takes more than half a second for that frame, and a click before it finds nothing in place.
    await eventually(async () => assert.ok(await p.evaluate(() => new Promise<number>((ok) => requestAnimationFrame((a) => requestAnimationFrame((b) => ok(b - a))))) < 100))
    await p.click('.side nav >> text=users')
    await eventually(async () => assert.equal(await p.locator('.book').isVisible(), true))
    await done()
  })

  it('shows no rows in a bare reference, and signs people in by name', async () => {
    const { p, done } = await open('?table=users', { reference: true, name: 'Shop', users: [{ name: 'ana', password: 'correct horse' }, { name: 'bo', password: 'battery staple' }] })
    await p.waitForSelector('text=Sign in to Shop')
    await p.keyboard.type('bo')
    await p.keyboard.press('Tab')
    await p.keyboard.type('correct horse')
    await p.keyboard.press('Enter')
    await p.waitForSelector('text=Wrong name or password.')
    await p.keyboard.type('battery staple')
    await p.keyboard.press('Enter')
    await p.waitForSelector('[data-id="t:main.users"] .columns')
    assert.equal(await p.locator('text=Run').count(), 0)
    assert.equal(await p.locator('.side nav small, .says small').filter({ hasText: /3k|3,000/ }).count(), 0)
    await p.click('.acts >> text=Overview')
    await eventually(async () => assert.equal(await p.textContent('.who p'), 'boCan see the structure'))
    // How an agent gets in, with this page's own address, and the choice stays.
    const card = p.locator('.ex:has(h2:text("Agents"))')
    const at = await p.evaluate(() => document.baseURI)
    assert.equal(await card.locator('pre').innerText(), `claude mcp add --transport http shop \\\n  ${at}mcp \\\n  --header "Authorization: Bearer $SHOP_TOKEN"`)
    assert.match(await card.innerText(), /The token is bo:password/)
    await card.locator('.choose').click()
    await p.click('.menu >> text=Codex')
    await eventually(async () => assert.match(await card.locator('pre').innerText(), /^codex mcp add shop \\\n {2}--url http\S+\/mcp \\\n {2}--bearer-token-env-var SHOP_TOKEN$/))
    // The files open for whoever is signed in.
    for (const [f, start] of [['llms.txt', '# Shop'], ['reference.md', '# Shop'], ['reference.json', '{'], ['schema.sql', '-- Shop']] as const) {
      assert.equal(await p.locator(`.files a:text-is("${f}")`).evaluate((a: HTMLAnchorElement) => a.href), at + f)
      assert.ok((await p.evaluate((u: string) => fetch(u).then((r) => r.text()), at + f)).startsWith(start), f)
    }
    await p.click('.who >> text=Sign out')
    await p.waitForSelector('text=Sign in to Shop')
    await done()
  })

  it('marks the row somebody is in, and gives each table a menu', async () => {
    const { p, cell, ready, done, view } = await open('?table=users')
    await ready()
    await (await cell(3, 'name')).click()
    await eventually(async () => assert.deepEqual(await p.locator(`${view}.gw.at`).evaluateAll((a: HTMLElement[]) => a.map((x) => x.getAttribute('aria-rowindex'))), ['3']))
    await p.keyboard.press('ArrowDown')
    await eventually(async () => assert.deepEqual(await p.locator(`${view}.gw.at`).evaluateAll((a: HTMLElement[]) => a.map((x) => x.getAttribute('aria-rowindex'))), ['4']))
    // At the end of the row, where the dots are once the pointer is on it.
    const r = await p.locator('.side nav button:has-text("posts")').boundingBox()
    await p.mouse.move(r.x + r.width - 14, r.y + r.height / 2)
    await p.waitForTimeout(50)
    await p.mouse.down()
    await p.mouse.up()
    assert.equal(await p.textContent('.strip [aria-selected=true]'), 'users', 'the menu does not open the table')
    await p.click('.menu >> text=Show in the reference')
    await eventually(async () => assert.equal(await p.textContent(`${view}.jump`), 'posts'))
    // The list folds away under its name.
    await p.click('.side nav h3 >> text=Tables')
    assert.equal(await p.locator('.side nav > button').count(), 0)
    await p.click('.side nav h3 >> text=Tables')
    assert.equal(await p.locator('.side nav > button').count(), 7)
    await done()
  })

  it('draws a large schema in parts', async () => {
    const { db, p, ready, done, view } = await open('?table=users')
    await ready()
    db.exec('begin;' + Array.from({ length: 400 }, (_, i) => `create table t${i} (id integer primary key, up int${i ? ` references t${i >> 1}(id)` : ''}, note text);`).join('') + 'commit')
    await p.click('.side .db')
    await p.click('.menu >> text=Reload the table list')
    await p.waitForSelector('.side nav >> text=t399')
    await p.click('.acts >> text=Diagram')
    await p.waitForSelector(`${view}.node.small`)
    assert.ok((await p.locator(`${view}.node`).count()) > 400, 'all of it fits')
    for (let i = 0; i < 10; i++) await p.click(`${view}[aria-label=Larger]`)
    await eventually(async () => {
      const n = await p.locator(`${view}.node:not(.small)`).count()
      assert.ok(n > 0 && n < 200, `${n} drawn`)
    })
    await done()
  })

  it('asks for the password, and again when it runs out', async () => {
    const { p, ready, done } = await open('?table=users', { password: 'correct horse', write: true })
    await p.waitForSelector('.login')
    await p.keyboard.type('wrong horse')
    await p.keyboard.press('Enter')
    await p.waitForSelector('text=Wrong password.')
    await p.keyboard.type('correct horse')
    await p.keyboard.press('Enter')
    await ready()
    await p.context().clearCookies()
    await p.click('[aria-label=Reload]')
    await p.waitForSelector('dialog .login')
    await p.fill('dialog input', 'correct horse')
    await p.keyboard.press('Enter')
    await p.waitForSelector('dialog', { state: 'detached' })
    await done()
  })

  it('shows hostile names and values as text', async () => {
    const { db, p, ready, done } = await open('?table=pairs')
    await ready()
    const evil = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>'
    const q = `"${evil.replaceAll('"', '""')}"`
    db.exec(`create table ${q} (id integer primary key, ${q} text, up int references users(id)); insert into ${q} values (1, '${evil}', 1)`)
    await p.reload()
    await p.click('.side button:has-text("<img")')
    await ready()
    assert.match(await p.textContent('.view:not([hidden]) .gw:not([hidden])'), /<img src=x onerror/)
    await p.click('.view:not([hidden]) [role=tab]:has-text("Structure")')
    await p.click('.side button:has-text("Diagram")')
    await p.keyboard.press('Alt+KeyN')
    await (await sqlOf(p)).click()
    await p.keyboard.insertText(`select '${evil}' as ${q} -- ${evil}`)
    await p.keyboard.press('Control+Enter')
    await ready()
    await p.keyboard.press('Control+KeyK')
    await p.keyboard.type('<img')
    await p.waitForTimeout(150)
    assert.equal(await p.evaluate(() => (globalThis as any).hacked ?? document.querySelectorAll('.sk img').length), 0)
    await done()
  })

  it('keeps still while it loads', async () => {
    const { p, ready, done } = await open('?table=users')
    await ready()
    await p.addInitScript(`window.moved = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.moved += e.value }).observe({ type: 'layout-shift', buffered: true })
      window.blank = 0; const look = () => { if (document.querySelector('.side .ghost')) window.blank++; requestAnimationFrame(look) }; look()`)
    await p.reload()
    await ready()
    assert.equal(await p.evaluate('window.blank'), 0, 'on a second visit the tables are there in the first frame')
    for (const t of ['posts', 'pairs', 'users']) { await p.click(`.side nav >> text=${t}`); await ready() }
    const moved = await p.evaluate('window.moved')
    assert.ok(moved < 0.001, `moved ${moved}`)
    await done()
  })

  it('wears what is picked in Settings, and starts with it the next time', async () => {
    const { p, cell, ready, done, view } = await open('?table=users')
    await ready()
    const root = () => p.evaluate(() => { const s = getComputedStyle(document.documentElement); return { bg: s.backgroundColor, scheme: s.colorScheme, kept: JSON.parse(localStorage.getItem('stroke-studio')!).look } })
    const high = () => p.locator(`${view}.gw[aria-rowindex="2"]`).evaluate((e: Element) => e.getBoundingClientRect().height)
    await p.keyboard.press('Control+,')
    await p.click('.modes >> text=Dark')
    await p.click('.themes >> text=Midnight')
    assert.deepEqual(await root(), { bg: 'rgb(13, 18, 32)', scheme: 'dark', kept: { mode: 'dark', theme: 'midnight' } })
    await p.fill('.dress [aria-label^="Background, as"]', '#102030')
    assert.equal((await root()).bg, 'rgb(16, 32, 48)')
    // Rows get lower, and a click still lands on the row under it.
    await p.click('.dress nav >> text=Rows and layout')
    await p.click('.dress .choose[aria-label^="Row height"]')
    await p.click('.menu >> text=Compact')
    await eventually(async () => assert.equal(await high(), 24))
    await p.keyboard.press('Escape')
    await p.waitForSelector('.dress', { state: 'detached' })
    await (await cell(9, 'name')).click()
    const middle = (l: any) => l.evaluate((e: Element) => { const b = e.getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)] })
    const [x, y] = await middle(await cell(9, 'name'))
    await eventually(async () => { const [a, b] = await middle(p.locator(`${view}.gf`)); assert.ok(Math.abs(a - x) < 3 && Math.abs(b - y) < 3, `${a},${b} is not on ${x},${y}`) })

    // Before the studio's own script has run.
    let go = () => {}
    const held = new Promise<void>((r) => { go = r })
    await p.route(/studio-\w+\.js/, async (r: any) => { await held; await r.continue() })
    await p.reload({ waitUntil: 'commit' })
    await p.waitForSelector('#app', { state: 'attached' })
    assert.equal(await p.locator('#app *').count(), 0)
    assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(16, 32, 48)')
    go()
    await ready()
    await eventually(async () => assert.equal(await high(), 24))

    // As text: a wrong one changes nothing, a good one is worn whole, and CSS that loads something isn't.
    await p.keyboard.press('Control+,')
    await p.click('.dress nav >> text=CSS and sharing')
    await p.fill('#sk-look', '{"theme":')
    await p.waitForSelector("text=this isn't JSON")
    assert.equal((await root()).bg, 'rgb(16, 32, 48)')
    await p.fill('#sk-look', '{"theme":"paper","mode":"light","css":"--row: 40px; .gh b { color: rgb(1, 2, 3) }"}')
    assert.equal((await root()).bg, 'rgb(251, 248, 241)')
    await eventually(async () => assert.equal(await high(), 40))
    const head = () => p.locator(`${view}.gh b`).first().evaluate((e: Element) => getComputedStyle(e).color)
    assert.equal(await head(), 'rgb(1, 2, 3)')
    await p.fill('[aria-label="Your own CSS"]', '.gh b { color: rgb(1, 2, 3); background: url(/x) }')
    assert.notEqual(await head(), 'rgb(1, 2, 3)')
    await p.click('.dress >> text=Reset')
    assert.deepEqual((await root()).kept, {})
    assert.equal(await p.evaluate(() => document.documentElement.style.cssText), '')
    await done()
  })

  it('brings its own typefaces', async () => {
    const { p, ready, done } = await open('?table=users')
    const seen: any[] = []
    p.on('response', (r: any) => r.url().endsWith('.woff2') && seen.push(r))
    await p.reload()
    await ready()
    await eventually(async () => assert.deepEqual(await p.evaluate(() => [...document.fonts].map((f) => `${f.family.replaceAll('"', '')} ${f.status}`).sort()), ['Adwaita Mono loaded', 'Adwaita Sans loaded']))
    for (const r of seen) assert.deepEqual([r.status(), r.headers()['content-type'], /immutable/.test(r.headers()['cache-control'])], [200, 'font/woff2', true])
    const families = await p.evaluate(() => getComputedStyle(document.querySelector('.side')!).fontFamily.split(',').slice(0, 3).map(name => name.trim().replaceAll('"', '')))
    assert.deepEqual(families, ['-apple-system', 'BlinkMacSystemFont', 'Adwaita Sans'])
    await done()
  })

  it('starts with the look the app gives it, and can keep to it', async () => {
    const mine = await open('?table=users', { auth: false, theme: { theme: 'grove', mode: 'dark', light: { accent: '#aa0000' }, css: '"><img src=x>' } })
    await mine.ready()
    const bg = (p: any) => p.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
    assert.equal(await bg(mine.p), 'rgb(13, 20, 16)')
    await mine.p.keyboard.press('Control+,')
    await mine.p.click('.themes >> text=Rose')
    assert.equal(await bg(mine.p), 'rgb(22, 15, 18)', 'the person comes first')
    await mine.p.click('.dress >> text=Reset')
    assert.equal(await bg(mine.p), 'rgb(13, 20, 16)', 'and goes back to what the app gave')
    await mine.done()

    const { p, ready, done } = await open('?table=users', { auth: false, theme: 'dark', customize: false })
    await ready()
    assert.equal(await bg(p), 'rgb(12, 12, 13)')
    // Only the shortcuts are left.
    assert.equal(await p.locator('[aria-label=Settings]').count(), 0)
    await p.click('[aria-label="Keyboard shortcuts"]')
    await eventually(async () => assert.deepEqual(await p.locator('.dress nav button').allTextContents(), ['Keyboard shortcuts']))
    await done()
  })
})
