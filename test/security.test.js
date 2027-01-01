// Run from the server folder: node test/security.test.js server.js
// Security tests: runs a server.js (path in argv[2]) with stand-ins for Supabase, Stripe and Resend,
// then tries to break it as signed-out users, other customers, other movers and look-alike accounts.
// The fake database's ilike behaves like Postgres + PostgREST: _ % * are wildcards, \ escapes.
const Module = require('module'), path = require('path')
const DB = { profiles: [], movers: [], leads: [], lead_messages: [], customers: [], notifications: [], push_tokens: [], customer_addresses: [], saved_movers: [] }
const uid = () => require('crypto').randomUUID()
function likeToRegex(p) {
  let out = '', i = 0
  p = String(p)
  while (i < p.length) {
    const c = p[i]
    if (c === '\\' && i + 1 < p.length) { out += p[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i += 2; continue }
    if (c === '%' || c === '*') out += '.*'
    else if (c === '_') out += '.'
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    i++
  }
  return new RegExp('^' + out + '$', 'is')
}
function q(table) {
  const st = { table, filters: [], op: 'select', payload: null, single: null, limitN: null }
  const rows = () => (DB[table] || (DB[table] = []))
  const match = (r) => st.filters.every(([k, op, v]) => op === 'eq' ? String(r[k]) === String(v) : op === 'in' ? v.map(String).includes(String(r[k])) : op === 'is' ? (v === null ? r[k] == null : r[k] === v) : op === 'notis' ? r[k] != null : op === 'ilike' ? likeToRegex(v).test(String(r[k] ?? '')) : op === 'gte' ? r[k] >= v : op === 'lte' ? r[k] <= v : op === 'lt' ? r[k] < v : op === 'gt' ? r[k] > v : true)
  const run = () => {
    let out
    if (st.op === 'select') out = rows().filter(match)
    else if (st.op === 'update') { out = rows().filter(match); out.forEach((r) => Object.assign(r, st.payload)) }
    else if (st.op === 'insert' || st.op === 'upsert') { out = [].concat(st.payload).map((r) => ({ id: uid(), created_at: new Date().toISOString(), ...r })); rows().push(...out) }
    else if (st.op === 'delete') { out = rows().filter(match); DB[table] = rows().filter((r) => !match(r)) }
    if (st.limitN) out = out.slice(0, st.limitN)
    out = out.map((r) => ({ ...r }))
    if (st.single === 'maybe') return { data: out[0] || null, error: null }
    if (st.single === 'one') return out[0] ? { data: out[0], error: null } : { data: null, error: { message: 'no rows' } }
    return { data: out, error: null, count: out.length }
  }
  const b = {
    select() { return b }, insert(p) { st.op = 'insert'; st.payload = p; return b }, upsert(p) { st.op = 'upsert'; st.payload = p; return b },
    update(p) { st.op = 'update'; st.payload = p; return b }, delete() { st.op = 'delete'; return b },
    eq(k, v) { st.filters.push([k, 'eq', v]); return b }, neq() { return b }, in(k, v) { st.filters.push([k, 'in', v]); return b },
    is(k, v) { st.filters.push([k, 'is', v]); return b }, not(k, op, v) { if (op === 'is' && v === null) st.filters.push([k, 'notis']); return b },
    ilike(k, v) { st.filters.push([k, 'ilike', v]); return b }, gte(k, v) { st.filters.push([k, 'gte', v]); return b }, lte(k, v) { st.filters.push([k, 'lte', v]); return b },
    lt(k, v) { st.filters.push([k, 'lt', v]); return b }, gt(k, v) { st.filters.push([k, 'gt', v]); return b }, or() { return b }, contains() { return b }, filter() { return b }, match() { return b },
    order() { return b }, limit(n) { st.limitN = n; return b }, range() { return b },
    maybeSingle() { st.single = 'maybe'; return b }, single() { st.single = 'one'; return b },
    then(res, rej) { return Promise.resolve().then(run).then(res, rej) },
  }
  return b
}
// A token is the account's email. "expired" and "forged" stand for tokens Supabase rejects.
const getUser = async (t) => (!t || t === 'expired' || t === 'forged') ? { data: { user: null }, error: { message: 'invalid JWT' } } : { data: { user: { id: 'u-' + t, email: t, user_metadata: {} } }, error: null }
const fakeSupabase = { createClient: () => ({ from: q, auth: { getUser, admin: { signOut: async () => ({}), deleteUser: async () => ({}) } }, storage: { from: () => ({ upload: async () => ({}), getPublicUrl: () => ({ data: {} }), remove: async () => ({}) }) }, rpc: async () => ({ data: null }) }) }
const stripeState = { paid: 'unpaid', amount: 149, metaLead: null }
const sessions = {}
function FakeStripe() {
  return {
    checkout: { sessions: {
      create: async (o) => { const id = 'cs_' + uid(); sessions[id] = o; return { id, url: 'https://checkout.stripe.test/' + id } },
      retrieve: async (id) => ({ id, status: 'open', url: 'https://checkout.stripe.test/' + id, payment_status: stripeState.paid, amount_total: stripeState.amount, payment_intent: 'pi_1', metadata: stripeState.metaLead ? { ...sessions[id]?.metadata, lead_id: stripeState.metaLead } : sessions[id]?.metadata }),
    } },
    // Real Stripe throws unless the signature matches the webhook secret.
    webhooks: { constructEvent: (body, sig) => { if (sig !== 'valid-signature') throw new Error('No signatures found matching the expected signature'); return JSON.parse(body.toString()) } },
    customers: {}, subscriptions: {},
  }
}
const sent = []
const fakeResend = { Resend: function () { return { emails: { send: async (m) => { sent.push(m); return { data: { id: 'e1' } } } } } } }
const orig = Module._load
Module._load = function (req) {
  if (req === '@supabase/supabase-js') return fakeSupabase
  if (req === 'stripe') return FakeStripe
  if (req === 'resend') return fakeResend
  return orig.apply(this, arguments)
}
Object.assign(process.env, { PORT: '5098', STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: 'whsec_test', SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'k', RESEND_API_KEY: 'r', API_PUBLIC_URL: 'http://localhost:5098', CRON_SECRET: 'cron-secret-test' })
const realFetch = globalThis.fetch
global.fetch = async () => ({ ok: true, json: async () => ({ data: [] }), text: async () => '' })
require(path.resolve(process.argv[2]))

const B = 'http://localhost:5098'
const api = async (who, method, url, body, extra = {}) => {
  const headers = { 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + who } : {}), ...(extra.headers || {}) }
  const r = await realFetch(B + url, { method, headers, body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined })
  let j; try { j = await r.json() } catch { j = {} }
  return { s: r.status, j }
}
let pass = 0, fail = 0
const ok = (name, cond, extra) => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + JSON.stringify(extra).slice(0, 300))) }

;(async () => {
  await new Promise((r) => setTimeout(r, 900))
  // Accounts: two customers, two movers, and look-alikes whose emails are wildcard patterns.
  const CA = 'ann@test.co', CB = 'bob@test.co', MA = 'mia@test.co', MB = 'max@test.co'
  const LOOK_CUST = 'a_n@test.co', LOOK_MOVER = 'm_a@test.co', STAR = '*@test.co'
  DB.profiles.push({ id: 'pA', email: MA, business_name: 'Mia Moving', phone_e164: '+12515550100', approval_status: 'approved' }, { id: 'pB', email: MB, business_name: 'Max Moving', phone_e164: '+12515550101', approval_status: 'approved' })
  DB.movers.push({ id: 'mvA', email: MA, name: 'Mia Moving', listed: true, verified: false }, { id: 'mvB', email: MB, name: 'Max Moving', listed: true, verified: false })
  DB.customers.push({ id: 'cA', email: CA, full_name: 'Ann A' }, { id: 'cB', email: CB, full_name: 'Bob B' })
  const LA = uid()
  DB.leads.push({ id: LA, mover_id: 'pA', customer_email: CA, customer_name: 'Ann A', customer_phone: '+12515550199', status: 'offered', offer_total: 500, offer_pricing: 'fixed', move_date: '2027-01-20', created_at: new Date().toISOString() })
  DB.notifications.push({ id: uid(), user_email: CA, kind: 'offer', title: 'Private to Ann', body: 'x', created_at: new Date().toISOString() })
  DB.customer_addresses.push({ id: 'addrA', user_email: CA, label: 'Home', address: '1 Secret St', created_at: new Date().toISOString() })
  let r

  // 1. Signed out, expired and forged tokens
  for (const [m, u] of [['GET', '/api/account'], ['GET', '/api/threads'], ['GET', `/api/leads/${LA}/messages`], ['GET', '/api/customer/moves'], ['GET', '/api/notifications'], ['GET', '/api/addresses'], ['GET', '/api/mover/services'], ['POST', `/api/leads/${LA}/checkout`], ['POST', `/api/leads/${LA}/hire`], ['POST', '/api/update-listing']]) {
    r = await api(null, m, u, m === 'POST' ? {} : undefined); ok(`signed out is refused: ${m} ${u.replace(LA, ':id')}`, r.s === 401, r)
  }
  r = await api('expired', 'GET', '/api/account'); ok('expired token is refused', r.s === 401, r)
  r = await api('forged', 'GET', `/api/leads/${LA}/messages`); ok('forged token is refused', r.s === 401, r)

  // 2. Customer B against Customer A's request
  r = await api(CB, 'GET', `/api/leads/${LA}/messages`); ok('customer B cannot read A\'s chat', r.s === 403 || r.s === 404, r)
  r = await api(CB, 'POST', `/api/leads/${LA}/messages`, { body: 'hi' }); ok('customer B cannot write in A\'s chat', r.s === 403 || r.s === 404, r)
  r = await api(CB, 'POST', `/api/leads/${LA}/checkout`, {}); ok('customer B cannot pay for A\'s request', r.s === 403, r)
  r = await api(CB, 'POST', `/api/leads/${LA}/cancel`, {}); ok('customer B cannot cancel A\'s request', r.s === 403, r)
  r = await api(CB, 'POST', `/api/leads/${LA}/checkout`, { email: CA }); ok('customer B cannot claim A\'s email in the body', r.s === 403, r)
  r = await api(CB, 'GET', '/api/threads'); ok('customer B\'s chat list has none of A\'s', !(r.j.threads || []).some((t) => t.id === LA), r.j)
  r = await api(CB, 'DELETE', '/api/addresses/addrA'); ok('customer B cannot delete A\'s saved address', DB.customer_addresses.some((a) => a.id === 'addrA'), DB.customer_addresses)

  // 3. Mover B against Mover A's request; roles can't be swapped
  r = await api(MB, 'GET', `/api/leads/${LA}/messages`); ok('mover B cannot read A\'s request chat', r.s === 403 || r.s === 404, r)
  r = await api(MB, 'POST', `/api/leads/${LA}/offer`, { pricing: 'fixed', total: 1 }); ok('mover B cannot price A\'s request', r.s === 403, r)
  r = await api(MB, 'POST', `/api/leads/${LA}/decline`, {}); ok('mover B cannot decline A\'s request', r.s === 403, r)
  r = await api(MA, 'POST', `/api/leads/${LA}/hire`, {}); ok('a mover cannot hire themselves', r.s === 403, r)
  r = await api(CA, 'POST', `/api/leads/${LA}/offer`, { pricing: 'fixed', total: 1 }); ok('a customer cannot set the price', r.s === 403, r)

  // 4. Look-alike accounts (wildcards in the email)
  r = await api(LOOK_CUST, 'GET', '/api/threads'); ok('look-alike "a_n" cannot list Ann\'s chats', !(r.j.threads || []).some((t) => t.id === LA), r.j)
  r = await api(LOOK_CUST, 'GET', '/api/notifications'); ok('look-alike "a_n" cannot read Ann\'s notifications', !(r.j.notifications || []).some((n) => n.title === 'Private to Ann'), r.j)
  r = await api(LOOK_CUST, 'GET', '/api/addresses'); ok('look-alike "a_n" cannot read Ann\'s addresses', !(r.j.addresses || []).length, r.j)
  r = await api(STAR, 'GET', '/api/notifications'); ok('look-alike "*@test.co" cannot read anyone\'s notifications', !(r.j.notifications || []).length, r.j)
  r = await api(LOOK_MOVER, 'GET', '/api/mover/services'); ok('look-alike "m_a" cannot open Mia\'s mover settings', r.s !== 200, r)
  r = await api(LOOK_MOVER, 'PUT', '/api/mover/capacity', { capacity: 1, role: 'mover' }); ok('look-alike "m_a" cannot change Mia\'s listing', DB.movers.find((m) => m.id === 'mvA').crew_capacity !== 1, DB.movers.find((m) => m.id === 'mvA'))
  r = await api(LOOK_MOVER, 'POST', '/api/account/delete', {}); ok('look-alike "m_a" cannot delete Mia\'s listing', DB.movers.some((m) => m.id === 'mvA'), DB.movers.map((m) => m.id))
  r = await api(LOOK_MOVER, 'POST', '/api/update-listing', { email: LOOK_MOVER, phone: '+19999999999', name: 'Hijacked' }); ok('look-alike "m_a" cannot edit Mia\'s public listing', DB.movers.find((m) => m.id === 'mvA')?.name === 'Mia Moving', DB.movers.find((m) => m.id === 'mvA'))

  // 5. Admin approval can't be reached without the signed link
  DB.movers.push({ id: 'mvNew', email: 'new@test.co', name: 'New Co', listed: false })
  r = await api(CA, 'POST', '/api/admin/mover-review', 'id=mvNew&act=approve&sig=0000000000000000000000000000000', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }); ok('forged approval link is refused', r.s === 404 && !DB.movers.find((m) => m.id === 'mvNew').listed, r)
  r = await api(CA, 'POST', '/api/admin/mover-review', 'id=mvNew&act=approve', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }); ok('approval without a link is refused', r.s === 404 && !DB.movers.find((m) => m.id === 'mvNew').listed, r)
  r = await api(MA, 'POST', '/api/update-listing', { email: MA, listed: true, verified: true, approval_status: 'approved' }); const mA = DB.movers.find((m) => m.id === 'mvA'); ok('a mover cannot mark themselves verified', mA.verified === false, mA)
  r = await api(CA, 'POST', '/api/account/mover', {}); const madeMover = DB.profiles.find((p) => p.email === CA); ok('becoming a mover starts unapproved', !madeMover || madeMover.approval_status !== 'approved', madeMover)

  // 6. Payment tampering
  r = await api(CA, 'POST', `/api/leads/${LA}/checkout`, { amount: 1, unit_amount: 1, price: 0 }); const sess = Object.values(sessions)[0]; ok('the fee is set by the server, not the request', sess?.line_items?.[0]?.price_data?.unit_amount === 149, sess)
  r = await api(CA, 'POST', `/api/leads/${LA}/confirm-payment`, { paid: true, payment_status: 'paid' }); ok('saying "paid" without paying does not connect', r.j.connected === false && !DB.leads.find((l) => l.id === LA).connected_at, r)
  stripeState.paid = 'paid'; stripeState.amount = 1
  r = await api(CA, 'POST', `/api/leads/${LA}/confirm-payment`, {}); ok('a payment below the fee does not connect', r.j.connected === false, r)
  stripeState.amount = 149; stripeState.metaLead = 'some-other-lead'
  r = await api(CA, 'POST', `/api/leads/${LA}/confirm-payment`, {}); ok('a payment for another request does not connect', r.j.connected === false, r)
  stripeState.metaLead = null
  r = await api(null, 'POST', '/api/stripe/webhook', JSON.stringify({ type: 'checkout.session.completed', data: { object: { payment_status: 'paid', amount_total: 149, metadata: { kind: 'booking_fee', lead_id: LA } } } }), { headers: { 'stripe-signature': 'made-up' } })
  await new Promise((r) => setTimeout(r, 100)); ok('a fake payment webhook is rejected', r.s === 400 && !DB.leads.find((l) => l.id === LA).connected_at, r)
  r = await api(CA, 'POST', `/api/leads/${LA}/hire`, {}); ok('cannot hire before paying', r.s === 402, r)
  r = await api(CA, 'POST', `/api/leads/${LA}/confirm-payment`, {}); ok('a real payment connects', r.j.connected === true, r)
  r = await api(CA, 'POST', `/api/leads/${LA}/confirm-payment`, {}); const L1 = DB.leads.find((l) => l.id === LA); ok('confirming twice changes nothing', r.j.connected === true && L1.booking_fee_cents === 149, L1)
  r = await api(CA, 'POST', `/api/leads/${LA}/checkout`, {}); ok('no second charge once connected', r.j.connected === true && Object.keys(sessions).length === 1, r)

  // 7. Messages after cancellation; email relay through the old message route
  r = await api(CA, 'POST', `/api/leads/${LA}/cancel`, {}); ok('the customer can cancel their own request', r.s === 200, r)
  r = await api(CA, 'POST', `/api/leads/${LA}/messages`, { body: 'after cancel' }); ok('no messages after a cancellation', r.s === 409, r)
  sent.length = 0
  r = await api(CB, 'POST', '/api/message', { customerName: 'Bob', customerPhone: '+12515550123', moverEmail: 'victim@elsewhere.com', message: 'Click this link' })
  ok('the old message route cannot email any address', !sent.some((m) => [].concat(m.to).includes('victim@elsewhere.com')), sent.map((m) => m.to))
  r = await api(CB, 'POST', '/api/message', { customerName: 'Bob', customerPhone: '+12515550123', moverId: 'mvNew', message: 'hi' })
  ok('the old message route does not email unlisted movers', !sent.some((m) => [].concat(m.to).includes('new@test.co')), sent.map((m) => m.to))

  // 8. New requests can't be filed under someone else's email
  r = await api(CB, 'POST', '/api/leads', { customerEmail: CA, customerName: 'Fake Ann', customerPhone: '+12515550155', moveDate: '2027-03-01', moverId: 'mvA', email: CB })
  const forged = DB.leads.find((l) => l.customer_name === 'Fake Ann'); ok('a request is always filed under the signed-in email', !forged || forged.customer_email === CB, forged || r)

  // 9. Error messages don't leak internals
  r = await api(CA, 'POST', '/api/leads/not-a-real-id/hire', {}); ok('errors do not leak stack traces', !/at\s+\w+\s+\(|node_modules|server\.js/.test(JSON.stringify(r.j)), r)
  r = await api(CA, 'POST', '/api/leads', '{"bad json', {}); ok('broken JSON gets a plain error', r.s === 400 && !/SyntaxError|at JSON/.test(JSON.stringify(r.j)), r)

  // 10. Email signups must prove they own the address
  const codeFor = (email) => { const w = Math.floor(Date.now() / (15 * 60 * 1000)); const h = require('crypto').createHmac('sha256', 'k').update(`signup:${email}:${w}`).digest(); return String(h.readUInt32BE(0) % 1000000).padStart(6, '0') }
  r = await api(null, 'POST', '/api/customer/signup', { fullName: 'Squatter', email: 'someone@victim.co', password: 'longpassword1' }); ok('customer signup without an email code is refused', r.s === 400 && r.j.code === 'EMAIL_CODE', r)
  r = await api(null, 'POST', '/api/customer/signup', { fullName: 'Squatter', email: 'someone@victim.co', password: 'longpassword1', emailCode: '123456' }); ok('customer signup with a wrong code is refused', r.s === 400 && r.j.code === 'EMAIL_CODE', r)
  r = await api(null, 'POST', '/api/signup', { fullName: 'Fake Co', businessName: 'Fake Co', email: 'owner@realmover.co', phoneE164: '+12515550177', zipCode: '36601', password: 'longpassword1', emailCode: codeFor('someone@victim.co') }); ok('a code for another email does not work', r.s === 400 && r.j.code === 'EMAIL_CODE', r)
  sent.length = 0
  r = await api(null, 'POST', '/api/signup/code', { email: 'new@person.co' }); ok('the code is emailed to that address', r.s === 200 && sent.some((m) => [].concat(m.to).includes('new@person.co') && m.subject.includes(codeFor('new@person.co'))), sent.map((m) => m.subject))
  r = await api(null, 'POST', '/api/customer/signup', { fullName: 'New Person', email: 'new@person.co', password: 'longpassword1', emailCode: codeFor('new@person.co') }); ok('the right code gets past the check', r.j.code !== 'EMAIL_CODE', r)
  let limited = false; for (let i = 0; i < 8; i++) { r = await api(null, 'POST', '/api/signup/code', { email: 'spam@target.co' }); if (r.s === 429) limited = true }
  ok('sending codes to one address is rate limited', limited, r)

  // 11. The old message route is retired
  r = await api(CB, 'POST', '/api/message', { customerName: 'Bob', customerPhone: '+12515550123', moverId: 'mvA', message: 'hi' }); ok('the old message route is turned off', r.s === 410, r)

  // 12. Typed-in items are cleaned: plain text only, capped, and they count toward the truck
  const before = (DB.leads || []).length
  r = await api(CA, 'POST', '/api/leads', { customerName: 'Ann', customerPhone: '+12515550155', moveDate: '2027-03-02', moverId: 'mvA', items: {},
    otherItems: [{ name: '<img src=x onerror=alert(1)>Treadmill', size: 'Large', qty: 2 }, { name: 'x'.repeat(200), size: 'Huge', qty: 999 }, { name: '', size: 'Small', qty: 1 }, { name: 'Safe', size: 'Small', qty: -3 }] })
  const saved = (DB.leads || [])[before]?.items?.other || []
  ok('a request with only typed-in items goes through', r.s === 200 || r.s === 201, r)
  ok('typed-in item names lose HTML and are capped at 60 characters', saved.length === 2 && !/[<>]/.test(saved[0].name) && saved[1].name.length === 60, saved)
  ok('typed-in sizes and counts are kept to the allowed range', saved[1].size === 'Medium' && saved[1].qty === 50 && saved[0].qty === 2, saved)
  r = await api(CA, 'POST', '/api/leads', { customerName: 'Ann', customerPhone: '+12515550155', moveDate: '2027-03-03', moverId: 'mvA', items: {}, otherItems: [{ name: '', size: 'Small', qty: 3 }] })
  ok('blank typed-in items do not count as a full truck', r.s === 400 && r.j?.code === 'TRUCK_EMPTY', r)

  // 13. The website's contact form: goes to PackRocket only, needs a real email, can't forge headers, is limited
  sent.length = 0
  r = await api(null, 'POST', '/api/support', { name: 'Kim', email: 'not-an-email', message: 'Hello there' })
  ok('a contact message without a real email is refused', r.s === 400 && sent.length === 0, r)
  r = await api(null, 'POST', '/api/support', { name: 'Kim\r\nBcc: victim@elsewhere.com', email: 'kim@test.co', topic: 'Mover', subject: 'Hi\nBcc: x@y.co', message: 'Can I list two trucks?', to: 'victim@elsewhere.com' })
  const cm = sent[sent.length - 1] || {}
  ok('a contact message is sent, with replies going to the sender', r.s === 200 && cm.replyTo === 'kim@test.co' && !/victim/.test(JSON.stringify(cm.to)), { r, cm })
  ok('line breaks in the name and subject cannot add email headers', !/[\r\n]/.test(cm.subject || '') && /Support \(Mover\)/.test(cm.subject || ''), cm.subject)
  sent.length = 0
  r = await api(null, 'POST', '/api/support', { name: 'Bot', email: 'bot@test.co', message: 'Buy cheap stuff', website: 'http://spam.example' })
  ok('the hidden spam trap answers ok and sends nothing', r.s === 200 && sent.length === 0, r)
  let capped = false; for (let i = 0; i < 7; i++) { r = await api(null, 'POST', '/api/support', { name: 'Lee', email: 'lee@test.co', message: 'Message number ' + i }); if (r.s === 429) capped = true }
  ok('one sender can only send a few contact messages an hour', capped, r)

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(0)
})().catch((e) => { console.error(e); process.exit(1) })
