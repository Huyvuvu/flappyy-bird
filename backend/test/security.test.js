// Kiểm thử bảo mật, không chạm cơ sở dữ liệu thật: npm test
const { test } = require('node:test')
const assert = require('node:assert/strict')
const jwt = require('jsonwebtoken')
const path = require('path')

process.env.SUPABASE_URL = 'http://127.0.0.1:9'          // cố ý không tồn tại
process.env.SUPABASE_ANON_KEY = 'test'
process.env.NODE_ENV = 'production'

async function boot(secret, env = {}) {
    process.env.JWT_SECRET = secret
    Object.assign(process.env, env)
    delete require.cache[path.join(__dirname, '..', 'server.js')]
    const app = require('../server.js')
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
    const base = `http://127.0.0.1:${srv.address().port}`
    const call = (url, body, token) => fetch(base + url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { call, stop: () => { srv.closeAllConnections(); srv.close() } }
}

test('thiếu khóa thì đăng nhập tắt và thẻ ký bằng khóa mặc định cũ bị từ chối', async () => {
    for (const secret of ['', 'default-secret', 'ngan']) {
        const s = await boot(secret)
        assert.equal((await s.call('/api/auth/login', { username: 'a', password: 'b' })).status, 503)
        const forged = jwt.sign({ id: 1, username: 'admin' }, 'default-secret')
        assert.equal((await s.call('/api/auth/me', undefined, forged)).status, 503)
        s.stop()
    }
})

test('có khóa thì thẻ giả bị từ chối, đầu vào sai kiểu bị chặn', async () => {
    const s = await boot('x'.repeat(40), { AUTH_LIMIT: '100' })
    assert.equal((await s.call('/api/auth/me', undefined, jwt.sign({ id: 1 }, 'default-secret'))).status, 403)
    assert.equal((await s.call('/api/auth/login', { username: { a: 1 }, password: ['x'] })).status, 400)
    assert.equal((await s.call('/api/auth/register', { username: 'huy', password: '1234' })).status, 400)
    for (const score of [-1, 1.5, 1e9, '5', null]) assert.equal((await s.call('/api/scores', { score })).status, 400, String(score))
    assert.equal((await s.call('/api-docs/')).status, 404)
    s.stop()
})

test('không ghi mật khẩu ra nhật ký', async () => {
    const seen = []
    const keep = { log: console.log, error: console.error }
    console.log = (...a) => seen.push(a.map(String).join(' ') + JSON.stringify(a)); console.error = console.log
    const s = await boot('x'.repeat(40), { AUTH_LIMIT: '100' })
    await s.call('/api/auth/login', { username: 'huy', password: 'mat-khau-bi-mat' })
    s.stop(); Object.assign(console, keep)
    assert.ok(!seen.join(' ').includes('mat-khau-bi-mat'))
})

test('thử mật khẩu quá nhiều lần thì bị chặn', async () => {
    const s = await boot('x'.repeat(40), { AUTH_LIMIT: '5' })
    let last
    for (let i = 0; i < 7; i++) last = await s.call('/api/auth/login', { username: 1, password: 1 })
    assert.equal(last.status, 429)
    s.stop()
})
