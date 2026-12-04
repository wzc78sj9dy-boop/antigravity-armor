import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildInjectExpression } from '../src/hud/cdp.mjs'

function fixture() {
  const nodes = [], timers = [], calls = []
  class Element {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.style = {}; this.value = ''; this.textContent = ''; this.listeners = {}
      const classes = new Set()
      this.classList = { add: (...names) => names.forEach(n => classes.add(n)), remove: (...names) => names.forEach(n => classes.delete(n)), contains: n => classes.has(n), toggle: (n, on) => on ? classes.add(n) : classes.delete(n) }
      nodes.push(this)
    }
    appendChild(node) { this.children.push(node); node.parentElement = this; return node }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn) }
    getBoundingClientRect() { return { x: 10, y: 300, left: 10, right: 510, top: 300, bottom: 350, width: 500, height: this.tagName === 'body' ? 800 : 50 } }
    querySelector(selector) { return this.children.find(n => selector === '.st' && n.className === 'st') || this.children.map(n => n.querySelector(selector)).find(Boolean) }
    set innerHTML(value) { this.html = value; if (value.includes('class="st"')) { const st = new Element('span'); st.className = 'st'; this.appendChild(st) } }
    contains(node) { return this === node || this.children.some(n => n.contains(node)) }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n => n !== this) }
  }
  const body = new Element('body'), head = new Element('head'), composer = new Element('textarea')
  body.appendChild(composer)
  const document = { body, head, documentElement: body, activeElement: null,
    createElement: tag => new Element(tag), getElementById: id => nodes.find(n => n.id === id),
    querySelectorAll: selector => selector.startsWith('textarea') ? [composer] : [], addEventListener() {},
  }
  const window = { innerWidth: 1200, innerHeight: 800, addEventListener() {} }
  const state = { token: 'initial', base: 'http://127.0.0.1:50101', seat: 'saved text' }
  const context = { window, document, location: { href: 'http://fixture/' },
    localStorage: { getItem: () => null, setItem() {} }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setInterval: fn => { timers.push(fn); return timers.length }, clearInterval() {}, setTimeout,
    fetch: async (url, opts) => {
      const token = opts.headers['X-Armor-Token']; calls.push({ url, token })
      const ok = token === state.token && url.startsWith(state.base)
      return { ok, status: ok ? 200 : 401, json: async () => url.endsWith('/api/seat') ? { text: state.seat } : { divert: { lane: 'neutral' }, host: { version: 'fixture' } } }
    },
  }
  const cfg = { projectRoot: fileURLToPath(new URL('../', import.meta.url)), hud: { port: 50101 } }
  return { state, calls, timers, document, window, context,
    attach: token => runInNewContext(buildInjectExpression(cfg, token), context),
    settle: () => new Promise(resolve => setImmediate(resolve)),
  }
}

export async function testHudReattachRefreshesTokenWithoutDuplicatingWidget() {
  const f = fixture()
  await f.attach('initial'); await f.settle()
  const widget = f.document.getElementById('armor-gear-host'), timerCount = f.timers.length
  f.state.token = 'rotated'
  await f.attach('rotated'); await f.settle()
  assert.equal(f.calls.at(-1).token, 'rotated', 'the existing widget must use the current control-service token')
  assert.equal(f.document.getElementById('armor-gear-host'), widget)
  assert.equal(f.timers.length, timerCount)
  assert.ok(f.window.__armorState)
}

export async function testHudAuthFailureClearsStaleActiveStateAndRecovers() {
  const f = fixture()
  await f.attach('initial'); await f.settle()
  assert.ok(f.window.__armorState)
  f.state.token = 'rotated'
  await f.window.__armorGearSync(); await f.settle()
  assert.equal(f.window.__armorState, null, 'a rejected state request must not leave cached active status')
  const status = f.document.getElementById('armor-panel').querySelector('.st')
  assert.equal(status.textContent, '鉴权失败')
  assert.equal(status.classList.contains('armed'), false)
  await f.attach('rotated'); await f.settle()
  assert.ok(f.window.__armorState)
  assert.equal(status.classList.contains('armed'), true)
}
