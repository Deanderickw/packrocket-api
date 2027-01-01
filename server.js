// @ts-nocheck
/* ========= PackRocket API — Express + Supabase + Stripe ========= */
const express = require("express")
const cors = require("cors")
const Stripe = require("stripe")
const { createClient } = require("@supabase/supabase-js")
const multer = require("multer")
const { Resend } = require("resend")
require("dotenv").config()

const PORT = process.env.PORT || 5050
const app = express()

/* ------------------------- init clients ------------------------- */

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
})

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

let _supabaseAuth = null
function getSupabaseAuth() {
  if (!_supabaseAuth) {
    const key = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
    _supabaseAuth = createClient(process.env.SUPABASE_URL, key)
  }
  return _supabaseAuth
}

const resend = new Resend(process.env.RESEND_API_KEY)
// Every email goes through here, so each attempt is written down: "accepted" once the email
// service takes it (that is not yet "delivered"), or "failed" with the service's own reason.
// The email library reports refusals in its answer instead of raising an error, which is why
// failures used to go unnoticed.
{
  const send = resend.emails.send.bind(resend.emails)
  resend.emails.send = async (opts) => {
    let r
    try { r = await send(opts) } catch (e) { r = { data: null, error: { message: e?.message || String(e) } } }
    const to = [].concat(opts?.to || []).join(", ").slice(0, 300), subject = String(opts?.subject || "").slice(0, 200)
    if (r?.error) console.error(`[email] FAILED to ${to} (${subject}): ${r.error.name || ""} ${r.error.message || JSON.stringify(r.error)}`)
    supabase.from("email_log").insert([{ to_email: to, subject, provider_id: r?.data?.id || null, status: r?.data?.id ? "accepted" : "failed", error: r?.error ? `${r.error.name || ""} ${r.error.message || JSON.stringify(r.error)}`.trim().slice(0, 500) : null }]).then(() => {}, () => {})
    return r
  }
}

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_TYPES.includes(String(file.mimetype).toLowerCase())),
})
// What a file really is, from its first bytes, so a renamed page or script can't be stored as a "photo".
function imageKind(buf) {
  if (!buf || buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg"
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png"
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "image/webp"
  if (buf.slice(4, 8).toString() === "ftyp" && /^(heic|heix|hevc|mif1|msf1|heim|heis)$/.test(buf.slice(8, 12).toString())) return "image/heic"
  return null
}
// Runs after multer on every upload route: refuses anything that isn't really an image.
function realImage(req, res, next) {
  if (!req.file) return next()
  const kind = imageKind(req.file.buffer)
  if (!kind) return res.status(400).json({ ok: false, code: "NOT_AN_IMAGE", error: "That file isn't a photo. Use a JPEG, PNG, WebP or HEIC image." })
  req.file.mimetype = kind
  next()
}

const LOGO_BUCKET = process.env.SUPABASE_LOGO_BUCKET || "logos"

/* ------------------------- helpers ------------------------- */

// Photo and logo files are public by address, so their folder must not be the owner's email.
// A keyed hash gives each account a stable folder that can't be turned back into an email.
function fileFolder(email) {
  const key = process.env.FILE_NAME_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "packrocket"
  return "a-" + require("crypto").createHmac("sha256", key).update(normalizeEmail(email)).digest("hex").slice(0, 24)
}

// Email lookups use ilike so old rows with capital letters still match. In ilike, _ and % are
// wildcards (and PostgREST reads * as %), so "jo_n@x.com" would also match "john@x.com".
// Escape them so a lookup only ever matches that one address.
function likeExact(v) { return String(v ?? "").replace(/[\\%_*]/g, (c) => "\\" + c) }

function normalizeEmail(email) {
  if (!email) return ""
  return String(email).trim().toLowerCase()
}

function computeProfileCompletion(profile) {
  if (!profile) return 0
  const fields = [
    profile.full_name,
    profile.business_name,
    profile.phone_e164,
    profile.city,
    profile.state,
    profile.zip,
    profile.logo_url,
  ]
  const filled = fields.filter((v) => v && String(v).trim() !== "").length
  const total = fields.length || 1
  return Math.round((filled / total) * 100)
}

function formatDateLabel(isoOrMillis) {
  if (!isoOrMillis) return "N/A"
  let date
  if (typeof isoOrMillis === "number") {
    date = new Date(isoOrMillis * 1000)
  } else {
    date = new Date(isoOrMillis)
  }
  if (isNaN(date.getTime())) return "N/A"
  const options = { month: "short", day: "numeric", year: "numeric" }
  return date.toLocaleDateString("en-US", options)
}

/*
  Turns whatever a mover set in their dashboard's "Response Time" field
  (movers.response_time — same field the listing card and profile page
  read via ["Response Time"]) into a "within ___" phrase that reads
  naturally inside "They typically respond ___." Mirrors the shortRT()
  parsing used on the frontend (PackRocketSearch.tsx /
  PackRocketMoverProfile.tsx) so the email always reflects the mover's
  actual configured response time instead of a hardcoded guess.
*/
function formatResponseTimePhrase(raw) {
  const s = String(raw || "").trim()
  if (!s) return "within a few hours"
  const m = s.match(/within\s+(\d+)\s*min/i)
  if (m) return `within ${m[1]} minutes`
  if (/within\s+1\s*hour/i.test(s)) return "within about an hour"
  if (/within\s+a\s+few\s+hours/i.test(s)) return "within a few hours"
  if (/same\s*day/i.test(s)) return "the same day"
  if (/within\s+24\s*hours/i.test(s)) return "within 24 hours"
  const stripped = s.replace(/^typically\s+responds\s*/i, "").trim()
  if (!stripped) return "within a few hours"
  const lower = stripped.toLowerCase()
  return lower.startsWith("within") || lower.startsWith("same") || lower.startsWith("in ")
    ? stripped
    : `within ${stripped}`
}

/*
  Crew type helpers — controls the "Crew Included" box on the listing card.
  Stored in movers.crew_type as either "truck" or "labor_only".
  Defaults to "truck" (Crew Included / Truck & equipment provided) when unset.
*/
const CREW_TYPE_LABELS = {
  truck: {
    label: "Crew Included",
    sublabel: "Truck & equipment provided",
  },
  labor_only: {
    label: "Labor Only",
    sublabel: "Bring your own truck",
  },
}

function getCrewLabels(crewType) {
  return CREW_TYPE_LABELS[crewType] || CREW_TYPE_LABELS.truck
}

// Parses movers.gallery_urls into a plain array of URL strings.
// Stored as a JSON string (same pattern as business_hours below), but this
// tolerates it already being an array (e.g. if the column is jsonb) and
// falls back to the legacy single photo_url field for movers that were
// never migrated to the multi-photo gallery.
function parseGalleryUrls(row) {
  if (!row) return []
  try {
    if (Array.isArray(row.gallery_urls)) return row.gallery_urls.filter(Boolean)
    if (row.gallery_urls) {
      const parsed = JSON.parse(row.gallery_urls)
      if (Array.isArray(parsed)) return parsed.filter(Boolean)
    }
  } catch (e) {
    // fall through to legacy handling below
  }
  return row.photo_url ? [row.photo_url] : []
}

function mapProfileToMover(profileRow) {
  if (!profileRow) return {}
  return {
    id: profileRow.id,
    name: profileRow.full_name || profileRow.business_name || "Mover",
    full_name: profileRow.full_name || "",
    business_name: profileRow.business_name || "",
    email: profileRow.email || "",
    phone: profileRow.phone_e164 || "",
    city: profileRow.city || "",
    state: profileRow.state || "",
    zip: profileRow.zip || "",
    logo: profileRow.logo_url || "",
    verified: true,
    rating: 4.9,
    jobsCompleted: 0,
    startingPrice:
      profileRow.starting_price !== null &&
      profileRow.starting_price !== undefined &&
      profileRow.starting_price !== ""
        ? Number(profileRow.starting_price)
        : undefined,
    features: [],
    plan: profileRow.plan || "Free",
    status: profileRow.status || "pending",
    profileCompletion: computeProfileCompletion(profileRow),
  }
}

async function geocodeMoverAddress({ city, state, zip }) {
  const parts = [city, state, zip].filter(Boolean).join(" ").trim()
  if (!parts) throw new Error("No address to geocode")

  // 1. Google Maps (primary)
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      const gUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(parts + ", US")}&key=${process.env.GOOGLE_MAPS_API_KEY}`
      const res = await fetch(gUrl, { signal: AbortSignal.timeout(8000) })
      const data = await res.json()
      if (data.status === "OK" && data.results?.[0]) {
        const loc = data.results[0].geometry.location
        return { lat: loc.lat, lng: loc.lng }
      }
      console.warn("Google geocoder no results:", data.status)
    } catch (e) {
      console.warn("Google geocoder failed:", e.message)
    }
  }

  // 2. Census fallback
  try {
    const censusUrl = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(parts + ", US")}&benchmark=Public_AR_Current&format=json`
    const res = await fetch(censusUrl, {
      headers: { "User-Agent": "PackRocket/1.0" },
      signal: AbortSignal.timeout(8000)
    })
    if (res.ok) {
      const data = await res.json()
      const match = data?.result?.addressMatches?.[0]
      if (match) {
        return { lat: parseFloat(match.coordinates.y), lng: parseFloat(match.coordinates.x) }
      }
    }
  } catch (e) {
    console.warn("Census geocoder failed:", e.message)
  }

  // 3. Nominatim fallback
  try {
    const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(parts)}&countrycodes=us&format=json&limit=1`
    const res = await fetch(nomUrl, {
      headers: { "User-Agent": "PackRocket/1.0 (packrocket.co)", "Accept": "application/json" },
      signal: AbortSignal.timeout(8000)
    })
    const contentType = res.headers.get("content-type") || ""
    if (res.ok && contentType.includes("application/json")) {
      const data = await res.json()
      if (data?.[0]) {
        return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) }
      }
    }
  } catch (e) {
    console.warn("Nominatim geocoder failed:", e.message)
  }

  throw new Error("All geocoders failed")
}

/* 
  Syncs a signed-up/updated profile into the movers table in Supabase.
  Previously this wrote to Airtable — now it writes to Supabase movers.
*/
async function upsertSupabaseMoverFromProfile(profileRow) {
  try {
    const email = normalizeEmail(profileRow.email)
    if (!email) return

    const name    = profileRow.business_name || profileRow.full_name || "Mover"
    const zip     = profileRow.zip   || ""
    // New movers give only a ZIP. Fill in their city, state and map spot from it (bundled ZIP list,
    // no network), so they show up in city searches and on the map right away.
    const fromZip = /^\d{5}$/.test(zip) ? require("zipcodes").lookup(zip) : null
    const city    = profileRow.city  || (fromZip ? String(fromZip.city).replace(/\b\w/g, (c) => c.toUpperCase()) : "")
    const state   = profileRow.state || fromZip?.state || ""
    const plan    = profileRow.plan  || "Free"
    const logoUrl = profileRow.logo_url || ""
    const startingPrice = profileRow.starting_price || null
    const radius  = profileRow.service_radius_miles ?? 50

    let lat = profileRow.lat ?? fromZip?.latitude ?? null
    let lng = profileRow.lng ?? fromZip?.longitude ?? null
    if ((city || state || zip) && (!lat || !lng)) {
      try {
        const coords = await geocodeMoverAddress({ city, state, zip })
        lat = coords.lat
        lng = coords.lng

        await supabase
          .from("profiles")
          .update({ lat, lng, geo_updated_at: new Date().toISOString() })
          .eq("email", email)
      } catch (geoErr) {
        console.warn("Geocode failed for", email, "—", geoErr.message)
      }
    }

    const moverData = {
      email,
      name,
      phone: profileRow.phone_e164 || "",
      city,
      state,
      zip,
      plan,
      service_radius_miles: radius,
    }
    // Only fill these from the profile when it has them. Movers set pricing and their logo in the
    // app (straight on this row), and an empty profile value must never erase those.
    if (logoUrl) moverData.logo_url = logoUrl
    if (startingPrice !== null && startingPrice !== undefined && startingPrice !== "") moverData.starting_price = startingPrice

    if (lat !== null) moverData.lat = lat
    if (lng !== null) moverData.lng = lng

    // Check if mover already exists in movers table
    const { data: existing } = await supabase
      .from("movers")
      .select("id")
      .ilike("email", likeExact(email))
      .maybeSingle()

    if (existing?.id) {
      await supabase.from("movers").update(moverData).eq("id", existing.id)
    } else {
      await supabase.from("movers").insert([moverData])
    }
  } catch (err) {
    console.error("Supabase movers sync failed:", err)
  }
}

/* ------------------------- Airtable shape mapper ------------------------- */

function mapMoverToAirtableShape(mover, own = false) {
  const crewLabels = getCrewLabels(mover.crew_type)

  return {
    id: mover.id,
    createdTime: mover.created_at || null,
    fields: {
      Name: mover.name,
      // Contact details stay private: only the mover's own record carries them. Customers get the
      // mover's phone after booking, from their move.
      ...(own ? { Email: mover.email, Phone: mover.phone } : {}),
      City: mover.city,
      State: mover.state,
      ZIP: mover.zip,
      Lat: mover.lat,
      Lng: mover.lng,
      Verified: mover.verified === true || mover.verified === "true" || mover.verified === "checked",
      ["Starting price"]: mover.starting_price ? Number(mover.starting_price) : undefined,
      Rating: mover.rating ? Number(mover.rating) : undefined,
      Features: mover.features
        ? String(mover.features).split(",").map((s) => s.trim()).filter(Boolean)
        : [],
      Logo: mover.logo_url ? [{ url: mover.logo_url }] : [],
      ["Hero Photo"]: mover.hero_photo_url ? [{ url: mover.hero_photo_url }] : [],
      // Gallery photos — up to 5 photos the mover can upload/delete directly
      // from the dashboard (see /api/upload-gallery-photo and
      // /api/delete-gallery-photo below). Backed by movers.gallery_urls, a
      // JSON array of storage URLs; falls back to the legacy single
      // photo_url column for movers who haven't uploaded any gallery photos
      // through the new flow yet.
      Photo: parseGalleryUrls(mover).map((url) => ({ url })),
      Description: mover.description || "",
      ["Service Areas"]: mover.service_areas || "",
      Services: mover.services
        ? String(mover.services).split(",").map((s) => s.trim()).filter(Boolean)
        : [],
      // Service categories the mover picked in the app (ids shared with the app's list).
      ["Service IDs"]: Array.isArray(mover.service_ids) ? mover.service_ids : null,
      // How a place search found this mover: their service area, their radius, or a wider look.
      ["Coverage"]: mover._coverage || "",
      ["Distance Miles"]: mover._distanceMiles ?? null,
      Plan: mover.plan || "Free",
      Badge: mover.badge || "",
     ["Business Hours"]: mover.business_hours || "",
      ["Price Range"]: mover.price_range_max ? `$0–$${mover.price_range_max}` : "",
      // How quickly the mover typically responds — editable from the dashboard.
      // Falls back to a default phrase on the card when not set.
      ["Response Time"]: mover.response_time || "",
      // Verified badge subtitle shown under "PackRocket Verified" on the card.
      // Editable by movers (or in Supabase directly); falls back to a default.
      // NOTE: key must be "Verified Tagline" to match what PackRocketSearch.tsx reads.
      ["Verified Tagline"]: mover.verified_subtitle || "Reliable movers • Customer favorite",
      // Crew / truck box on the listing card. crew_type is "truck" (default) or "labor_only".
      ["Crew Type"]: mover.crew_type || "truck",
      ["Crew Label"]: crewLabels.label,
      ["Crew Sublabel"]: crewLabels.sublabel,
      service_radius_miles: mover.service_radius_miles,
      // How the mover prices: "hourly", "start" (starting price) or "quote".
      ["Pricing Type"]: mover.pricing_type || (mover.starting_price ? "start" : "quote"),
      ["Hourly Rate"]: mover.hourly_rate ? Number(mover.hourly_rate) : undefined,
      ["Crew Size"]: mover.crew_size ? Number(mover.crew_size) : undefined,
      // The mover's own statement. PackRocket does not verify insurance:
      // "insured" = mover says they are insured, "on_request" = shares proof on request or on arrival.
      Insurance: mover.insurance_status || "",
      ["Truck Color"]: mover.truck_color || "",
      ["Truck Font"]: mover.truck_font || "",
      ["Truck Look"]: mover.truck_look || (["logo", "crew"].includes(mover.truck_font) ? mover.truck_font : "letters"),
      // Set by PackRocket after its own checks. Approval alone doesn't make a mover verified.
      ["PackRocket Verified"]: mover.verified === true,
      ["Truck Line 1"]: mover.truck_line1 || "",
      ["Truck Line 2"]: mover.truck_line2 || "",
      _distanceMiles: mover._distanceMiles ?? null,
    },
  }
}

/* ------------------------- Haversine ------------------------- */

function haversineMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.8
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLng = ((lng2 - lng1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

/* ------------------------- Stripe price IDs ------------------------- */

const PRICE_IDS = {
  Pro: process.env.STRIPE_PRICE_PRO,
  Enterprise: process.env.STRIPE_PRICE_ENTERPRISE,
}


// "2027-01-16" -> "Saturday, January 16" for messages people read.
function prettyMoveDate(d) {
  const t = new Date(`${d}T12:00:00Z`)
  return isNaN(t) ? String(d || "") : t.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })
}

/* ------------------------- CORS ------------------------- */

app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST", "PUT", "PATCH", "OPTIONS", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
)

/* ---------- RESEND WEBHOOK: delivery results for each email (before express.json) ----------
   In Resend: Webhooks -> Add endpoint -> https://packrocket-api.onrender.com/api/webhooks/resend,
   events email.delivered, email.bounced, email.complained, email.delivery_delayed. Put its
   signing secret (whsec_...) in Render as RESEND_WEBHOOK_SECRET. Unsigned calls are ignored. */
app.post("/api/webhooks/resend", express.raw({ type: "*/*" }), async (req, res) => {
  try {
    const secret = process.env.RESEND_WEBHOOK_SECRET || ""
    const id = req.get("svix-id") || "", ts = req.get("svix-timestamp") || "", sigs = (req.get("svix-signature") || "").split(" ")
    if (!secret || !id || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return res.status(400).end()
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64")
    const want = require("crypto").createHmac("sha256", key).update(`${id}.${ts}.${req.body.toString("utf8")}`).digest("base64")
    if (!sigs.some((x) => { const v = x.split(",")[1] || ""; return v.length === want.length && require("crypto").timingSafeEqual(Buffer.from(v), Buffer.from(want)) })) return res.status(400).end()
    const ev = JSON.parse(req.body.toString("utf8"))
    const status = { "email.delivered": "delivered", "email.bounced": "bounced", "email.complained": "complained", "email.delivery_delayed": "delayed" }[ev?.type]
    if (status && ev?.data?.email_id) await supabase.from("email_log").update({ status, error: status === "bounced" ? String(ev.data?.bounce?.message || "bounced").slice(0, 500) : null }).eq("provider_id", ev.data.email_id)
    return res.json({ ok: true })
  } catch (e) { console.error("Resend webhook error:", e?.message); return res.status(400).end() }
})

/* ---------- STRIPE WEBHOOK: must be BEFORE express.json ---------- */

app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    const sig = req.headers["stripe-signature"]
    let event

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      )
    } catch (err) {
      console.error("❌ Webhook signature error:", err.message)
      return res.status(400).send("Webhook Error")
    }

    res.sendStatus(200)

    ;(async () => {
      try {
        const type = event.type

        const updateProfileByCustomerId = async (customerId, updates) => {
          if (!customerId) return
          const { data: user, error: findErr } = await supabase
            .from("profiles")
            .select("id")
            .eq("stripe_customer_id", customerId)
            .maybeSingle()
          if (findErr) { console.error("Supabase lookup error:", findErr); return }
          if (!user?.id) return
          const { error: updErr } = await supabase
            .from("profiles")
            .update({ ...updates, updated_at: new Date().toISOString() })
            .eq("id", user.id)
          if (updErr) console.error("Supabase update error:", updErr)
        }

        if (type === "checkout.session.completed" && event.data.object?.metadata?.kind === "booking_fee") {
          await finalizeConnect(event.data.object.metadata.lead_id, event.data.object)
          return
        }
        if (type === "checkout.session.completed") {
          const session = event.data.object
          const customerId = session.customer
          const subscriptionId = session.subscription
          let currentPeriodEndISO = null
          if (subscriptionId) {
            const sub = await stripe.subscriptions.retrieve(subscriptionId)
            currentPeriodEndISO = new Date(sub.current_period_end * 1000).toISOString()
          }
          await updateProfileByCustomerId(customerId, {
            status: "active",
            stripe_subscription_id: subscriptionId || null,
            current_period_end: currentPeriodEndISO,
          })
          console.log("✅ checkout.session.completed → activated:", customerId)
        }

        if (type === "customer.subscription.updated") {
          const sub = event.data.object
          const statusMap = {
            active: "active",
            trialing: "active",
            past_due: "past_due",
            unpaid: "past_due",
            canceled: "canceled",
            incomplete: "pending",
            incomplete_expired: "canceled",
            paused: "paused",
          }
          await updateProfileByCustomerId(sub.customer, {
            stripe_subscription_id: sub.id,
            status: statusMap[sub.status] || "active",
            current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
          })
        }

        if (type === "invoice.paid") {
          const invoice = event.data.object
          const customerId = invoice.customer
          const subscriptionId = invoice.subscription
          let currentPeriodEndISO = null
          if (subscriptionId) {
            const sub = await stripe.subscriptions.retrieve(subscriptionId)
            currentPeriodEndISO = new Date(sub.current_period_end * 1000).toISOString()
          }
          await updateProfileByCustomerId(customerId, {
            status: "active",
            stripe_subscription_id: subscriptionId || null,
            current_period_end: currentPeriodEndISO,
          })
        }

        if (type === "invoice.payment_failed") {
          const invoice = event.data.object
          await updateProfileByCustomerId(invoice.customer, { status: "past_due" })
        }

        if (type === "customer.subscription.deleted") {
          const sub = event.data.object
          await updateProfileByCustomerId(sub.customer, {
            status: "canceled",
            stripe_subscription_id: sub.id,
            current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
          })
        }
      } catch (err) {
        console.error("⚠️ Webhook async handler error:", err)
      }
    })()
  }
)

/* --------------------- JSON middleware ------------------ */

app.set("trust proxy", 1) // Render's proxy: the visitor's address is the first hop
app.use(express.json({ limit: "200kb" }))

const hits = new Map()
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.until < now) hits.delete(k) }, 60_000).unref()
function over(key, max, windowMs) {
  const now = Date.now(), h = hits.get(key)
  if (!h || h.until < now) { hits.set(key, { n: 1, until: now + windowMs }); return false }
  h.n++
  return h.n > max
}
const MIN = 60_000
const LIMITS = [
  // [method, path test, max per window, window, by email too]
  ["POST", /^\/api\/(login|customer\/login|session\/social)$/, 10, 15 * MIN, true],
  ["POST", /^\/api\/(signup|customer\/signup)$/, 8, 60 * MIN, true],
  ["POST", /^\/api\/signup\/code$/, 5, 60 * MIN, true],
  ["POST", /^\/api\/(app\/)?forgot-password$/, 5, 60 * MIN, true],
  ["POST", /^\/api\/(app\/reset-password|reset-password|account\/password|update-password)$/, 10, 15 * MIN, true],
  ["POST", /^\/api\/leads$/, 15, 60 * MIN, false],
  ["POST", /^\/api\/leads\/[^/]+\/messages$|^\/api\/message$/, 60, 10 * MIN, false],
  ["POST", /^\/api\/(upload-|customer\/avatar)/, 30, 10 * MIN, false],
  ["POST", /^\/api\/leads\/[^/]+\/(checkout|confirm-payment|book|hire)$/, 30, 10 * MIN, false],
  ["POST", /^\/api\/(reports|support|reviews|search-count\/increment)/, 20, 10 * MIN, false],
  ["GET", /^\/api\/(movers|places)/, 300, 5 * MIN, false],
]
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next()
  const ip = req.ip || "?"
  if (over(`all:${ip}`, 900, 5 * MIN)) return res.status(429).json({ ok: false, code: "SLOW_DOWN", error: "Too many requests. Wait a minute and try again." })
  for (const [method, test, max, win, byEmail] of LIMITS) {
    if (req.method !== method || !test.test(req.path)) continue
    const email = byEmail ? normalizeEmail((req.body && req.body.email) || "") : ""
    if (over(`${test.source}:${ip}`, byEmail ? max * 3 : max, win) || (email && over(`${test.source}:${email}`, max, win))) {
      return res.status(429).json({ ok: false, code: "SLOW_DOWN", error: "Too many tries. Please wait a few minutes and try again." })
    }
  }
  next()
})

/* -------------------- Sign-in check --------------------
   Account routes used to trust the email in the request, so anyone who
   knew an email could act as that person. They now check the Supabase
   sign-in token sent as "Authorization: Bearer <accessToken>".

   REQUIRE_AUTH controls the rollout:
     unset/false  warn in the logs only, so the website keeps working
                  while it is updated to send the token
     "true"       reject requests without a valid token (401) or whose
                  email belongs to someone else (403)
   ------------------------------------------------------- */
const REQUIRE_AUTH = process.env.REQUIRE_AUTH !== "false"
console.log(`[auth] ${REQUIRE_AUTH ? "Sign-in required for account routes" : "WARNING: REQUIRE_AUTH=false, account routes accept requests without sign-in"}`)
const PROTECTED_ROUTES = [
  /^\/api\/update-(password|email|listing|profile)$/,
  /^\/api\/mover-dashboard$/,
  /^\/api\/messages$/,
  /^\/api\/upload-(logo|hero|gallery-photo)$/,
  /^\/api\/delete-gallery-photo$/,
  /^\/api\/stripe\/(manage-billing|cancel-subscription)$/,
  /^\/api\/customer\/(me|update-profile|avatar|delete-account|saved-movers|moves|messages|reviews|mover-view|recently-viewed)$/,
  /^\/api\/reviews\/[^/]+\/(update|reply)$/,
  /^\/api\/leads\/[^/]+\/(offer|decline|book|hire|cancel|review|checkout|confirm-payment)$/,
  /^\/api\/mover\/delete-account$/,
  // A customer's requests and the conversation about them.
  /^\/api\/leads$/,
  /^\/api\/leads\/[^/]+\/messages$/,
  /^\/api\/leads\/confirm-email$/,
  /^\/api\/message$/,
  /^\/api\/upload-request-photo$/,
  // A mover's full listing record, including their email and phone.
  /^\/api\/movers\/by-email$/,
  // Writing a review (reading reviews stays public).
  /^\/api\/reviews$/,
]

async function signedInEmail(req) {
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)
  if (!m) return null
  const { data, error } = await supabase.auth.getUser(m[1])
  if (error || !data?.user?.email) return null
  return normalizeEmail(data.user.email)
}

app.use(async (req, res, next) => {
  if (!PROTECTED_ROUTES.some((r) => r.test(req.path))) return next()
  req.authChecked = true
  try { req.authEmail = await signedInEmail(req) } catch { req.authEmail = null }
  if (!req.authEmail) {
    if (REQUIRE_AUTH) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    console.warn(`[auth] no valid sign-in token: ${req.method} ${req.path}`)
  }
  next()
})

// Checks the email the request names against the signed-in account.
// Runs for JSON requests here, and again after multer on upload routes,
// because uploaded forms are only read once multer has run.
function matchSignedInEmail(req, res, next) {
  if (!req.authChecked || !req.authEmail) return next()
  const claimed = normalizeEmail((req.body && req.body.email) || req.query.email || "")
  if (claimed && claimed !== req.authEmail) {
    if (REQUIRE_AUTH) return res.status(403).json({ ok: false, code: "WRONG_ACCOUNT", error: "That belongs to a different account." })
    console.warn(`[auth] email does not match sign-in: ${req.method} ${req.path}`)
  }
  next()
}
app.use(matchSignedInEmail)

/* Sign out: ends this session on the server too, so a copied token or refresh token stops working. */
app.post("/api/session/logout", async (req, res) => {
  try {
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)
    if (m) await supabase.auth.admin.signOut(m[1], "local").catch(() => {})
    return res.json({ ok: true })
  } catch { return res.json({ ok: true }) }
})

/* Exchange a refresh token for a new access token (they expire after an hour). */
app.post("/api/session/refresh", async (req, res) => {
  try {
    const { refreshToken } = req.body || {}
    if (!refreshToken) return res.status(400).json({ ok: false, error: "Missing refreshToken" })
    const { data, error } = await getSupabaseAuth().auth.refreshSession({ refresh_token: refreshToken })
    if (error || !data?.session) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    return res.json({ ok: true, accessToken: data.session.access_token, refreshToken: data.session.refresh_token })
  } catch (err) {
    console.error("/api/session/refresh error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})
// Needed to parse the form-encoded body navigator.sendBeacon() sends for
// view tracking (see /api/customer/mover-view) — sendBeacon with a JSON
// Blob isn't a CORS-safelisted content type for cross-origin requests, so
// URLSearchParams (application/x-www-form-urlencoded) is used instead,
// which needs this parser. Doesn't affect any existing JSON routes, since
// each body parser only engages for its own matching Content-Type.
app.use(express.urlencoded({ extended: true }))

/* ------------------------ Health check ------------------------ */

app.get("/api/health", (_req, res) => res.json({ ok: true }))

/* ==========================================================================
   GLOBAL SEARCH COUNTER

   One real number, stored in Supabase, that every visitor sees the same
   value for — unlike localStorage, which is per-browser only.

   Requires this table + function in Supabase (run once, in the SQL editor):

   create table if not exists site_counters (
     key text primary key,
     value bigint not null default 0
   );

   insert into site_counters (key, value)
   values ('search_count', 15000)
   on conflict (key) do nothing;

   create or replace function increment_search_count()
   returns bigint as $$
     update site_counters set value = value + 1 where key = 'search_count'
     returning value;
   $$ language sql volatile;

   If you already ran this migration with a different seed value before,
   update the existing row once with:
     update site_counters set value = 15000 where key = 'search_count';
   ========================================================================== */

// Read the current count — called once when the search page loads.
app.get("/api/search-count", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("site_counters")
      .select("value")
      .eq("key", "search_count")
      .maybeSingle()

    if (error) {
      console.error("/api/search-count GET error:", error)
      return res.status(500).json({ ok: false, error: "Failed to fetch count" })
    }

    // First time this has ever run and the row doesn't exist yet —
    // seed it so future reads/increments have something to work with.
    if (!data) {
      const seedValue = 15000
      await supabase
        .from("site_counters")
        .upsert([{ key: "search_count", value: seedValue }])
      return res.json({ ok: true, count: seedValue })
    }

    return res.json({ ok: true, count: data.value })
  } catch (err) {
    console.error("/api/search-count GET error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

// Bump the count by 1 — called every time someone hits "Find movers".
// Uses a Postgres function (increment_search_count) so concurrent
// searches from different people don't clobber each other the way a
// plain "read value, add 1, write value" would under load.
app.post("/api/search-count/increment", async (req, res) => {
  try {
    const { data, error } = await supabase.rpc("increment_search_count")

    if (error) {
      console.error("increment_search_count RPC error:", error)
      return res.status(500).json({ ok: false, error: "Failed to increment count" })
    }

    const count = typeof data === "number" ? data : data?.[0]?.increment_search_count
    return res.json({ ok: true, count })
  } catch (err) {
    console.error("/api/search-count/increment error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ------------------------ Create Lead + Email Mover ------------------------ */

app.post("/api/leads", async (req, res) => {
  try {
    const {
      moverId,
      customerName,
      customerPhone,
      moveDate,
      pickupAddress,
      dropoffAddress,
      homeSize,
      notes,
      photoUrls,
      preferredTime,
      items,
      otherItems,
    } = req.body || {}

    if (req.authEmail) req.body.customerEmail = req.authEmail
    const customerEmail = req.body?.customerEmail
    if (!moverId || !customerName || !customerPhone || !moveDate) {
      return res.status(400).json({
        ok: false,
        error: "Missing required fields: moverId, customerName, customerPhone, moveDate",
      })
    }

    // Items the customer typed in because they aren't on the list: a short name, a rough size and a count.
    // Kept to 20 entries of plain text; stored with the list counts as items.other.
    const SIZES = new Set(["Small", "Medium", "Large"])
    const other = (Array.isArray(otherItems) ? otherItems : []).slice(0, 20).map((o) => ({
      name: typeof o?.name === "string" ? o.name.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60) : "",
      size: SIZES.has(o?.size) ? o.size : "Medium",
      qty: Number.isInteger(o?.qty) ? Math.min(50, Math.max(0, o.qty)) : 0,
    })).filter((o) => o.name && o.qty > 0)

    // A request has to say what's moving: at least one item in the truck.
    const itemCount = (items && typeof items === "object" && !Array.isArray(items)
      ? Object.values(items).reduce((n, q) => n + (Number.isFinite(Number(q)) && Number(q) > 0 ? Math.floor(Number(q)) : 0), 0)
      : Array.isArray(items) ? items.length : 0) + other.reduce((n, o) => n + o.qty, 0)
    if (itemCount < 1) {
      return res.status(400).json({ ok: false, code: "TRUCK_EMPTY", error: "Your truck is empty. Add items to continue." })
    }

    let moverEmail = ""
    let moverDisplayName = "Mover"
    let supabaseMoverId = null
    let moverPlan = "Free"

    // First try profiles table
    const { data: supabaseMover } = await supabase
      .from("profiles")
      .select("id, email, business_name, full_name, plan")
      .eq("id", moverId)
      .maybeSingle()

    if (supabaseMover?.email) {
      moverEmail = supabaseMover.email
      moverDisplayName = supabaseMover.business_name || supabaseMover.full_name || "Mover"
      supabaseMoverId = supabaseMover.id
      moverPlan = supabaseMover.plan || "Free"
    } else {
      // Fall back to movers table (manually added movers not yet signed up)
      const { data: moverRow } = await supabase
        .from("movers")
        .select("id, email, name, plan")
        .eq("id", moverId)
        .maybeSingle()

      if (moverRow?.email) {
        moverEmail = moverRow.email
        moverDisplayName = moverRow.name || "Mover"
        moverPlan = moverRow.plan || "Free"

        // Try to find a matching profile
        const { data: profileByEmail } = await supabase
          .from("profiles")
          .select("id, plan")
          .ilike("email", likeExact(moverRow.email))
          .maybeSingle()

        if (profileByEmail) {
          supabaseMoverId = profileByEmail.id
          moverPlan = profileByEmail.plan || moverPlan
        }
      }
    }

    if (!moverEmail) {
      return res.status(404).json({ ok: false, error: "Mover not found or missing email" })
    }

    // A request must be saved to the mover's account before anyone is told it was sent.
    if (!supabaseMoverId) {
      console.error("/api/leads: mover has no account to receive requests:", moverId, moverEmail)
      return res.status(409).json({ ok: false, code: "MOVER_CANNOT_RECEIVE", error: "This mover can't take requests in the app yet. Please pick another mover." })
    }

    // The mover marked this day unavailable, or their crews are already booked that day.
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(moveDate))) {
      const c = await closedDays(supabaseMoverId, moveDate, moveDate)
      if (c.off.includes(moveDate) || c.full.includes(moveDate)) {
        return res.status(409).json({ ok: false, code: "DATE_UNAVAILABLE", error: `${moverDisplayName} isn't available that day. Please pick another date.` })
      }
    }

    // The same request sent twice in a row (a double tap, a retry after a slow network) is one request.
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const { data: dupe } = customerEmail ? await supabase.from("leads").select("id")
      .eq("mover_id", supabaseMoverId).ilike("customer_email", likeExact(customerEmail)).eq("move_date", moveDate).gte("created_at", since)
      .order("created_at", { ascending: false }).limit(1).maybeSingle() : { data: null }
    if (dupe?.id) return res.json({ ok: true, leadId: dupe.id, duplicate: true })

    const { data: leadRow, error: leadErr } = await supabase
      .from("leads")
      .insert([{
        mover_id: supabaseMoverId,
        customer_name: customerName,
        customer_phone: customerPhone,
        customer_email: customerEmail || null,
        move_date: moveDate,
        pickup_address: pickupAddress || null,
        dropoff_address: dropoffAddress || null,
        home_size: homeSize || null,
        notes: notes || null,
        photo_urls: JSON.stringify(Array.isArray(photoUrls) ? photoUrls.filter(Boolean) : []),
        preferred_time: preferredTime || null,
        sent_status: "pending",
        // The app's item list, e.g. { "sofa": 1, "box": 20 }. Only whole numbers 0-500 are kept.
        items: (() => {
          const counts = items && typeof items === "object" && !Array.isArray(items)
            ? Object.fromEntries(Object.entries(items).filter(([k, v]) => k !== "other" && /^[a-z_]{1,30}$/.test(k) && Number.isInteger(v) && v >= 0 && v <= 500).slice(0, 60))
            : null
          return other.length ? { ...(counts || {}), other } : counts
        })(),
      }])
      .select("id")
      .single()
    if (leadErr || !leadRow?.id) {
      console.error("Lead insert error:", leadErr?.message)
      return res.status(500).json({ ok: false, code: "REQUEST_NOT_SAVED", error: "Your request didn't go through. Please try again." })
    }
    const leadId = leadRow.id

    // The customer's note starts the conversation thread.
    if (notes) {
      try { await supabase.from("lead_messages").insert([{ lead_id: leadId, sender_type: "customer", body: notes }]) }
      catch (threadErr) { console.error("Thread seed error (non-fatal):", threadErr?.message) }
    }

    // Tell the mover: a message in the app and an email. Neither can undo the saved request.
    await notifyInApp(moverEmail, "new_request", "New moving request!", "A customer is interested in your services. Tap to review their request.", `/job/${leadId}`, "mover")
    let providerId = null
    try {
      // A mover who turned off request emails still gets the in-app notice above (and push, if on).
      if (!(await getPrefs(moverEmail, "mover")).email.requests) throw Object.assign(new Error("Request emails are off"), { skip: true })
      const open = `${process.env.API_PUBLIC_URL || "https://packrocket-api.onrender.com"}/open/job/${leadId}`
      const r = await resend.emails.send({
        from: "PackRocket <leads@packrocket.co>",
        to: [moverEmail],
        bcc: process.env.LEADS_BCC_EMAIL ? [process.env.LEADS_BCC_EMAIL] : undefined,
        subject: "You have a new moving request!",
        // Customer details stay in the app: the email only says there's a request and how to open it.
        text: `You've received a new moving request through PackRocket.\n\nOpen PackRocket to review the customer's moving details, requested date, and inventory, and respond to the request.\n\nView request: ${open}\n\n– PackRocket`,
        html: `<!doctype html><html><body style="margin:0;padding:0;background:#F4F7F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:18px;overflow:hidden">
<tr><td style="background:#00853E;padding:20px 28px"><img src="https://packrocket-api.onrender.com/brand/logo-white.png" alt="PackRocket" height="30" style="display:block;height:30px;border:0"></td></tr>
<tr><td style="padding:28px 28px 8px"><h1 style="margin:0;font-size:22px;line-height:1.3;color:#10261A">You have a new moving request!</h1>
<p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#3B4A41">You've received a new moving request through PackRocket.</p>
<p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#3B4A41">Open PackRocket to review the customer's moving details, requested date, and inventory, and respond to the request.</p></td></tr>
<tr><td style="padding:20px 28px 30px"><a href="${open}" style="display:inline-block;background:#00853E;color:#fff;text-decoration:none;font-size:17px;font-weight:700;padding:14px 28px;border-radius:12px">View request</a></td></tr>
</table><p style="font-size:12px;color:#7A8A80;margin:14px 0 0">PackRocket · You get this because you're a mover on PackRocket.</p></td></tr></table></body></html>`,
      })
      providerId = r?.data?.id || null
    } catch (mailErr) { if (!mailErr?.skip) console.error("New request email failed (request is saved):", mailErr?.message) }
    // Later bumps of sent_status by messages don't hide this: email_provider_id stays empty unless accepted.
    await supabase.from("leads").update({ sent_status: providerId ? "sent" : "saved", sent_at: new Date().toISOString(), email_provider_id: providerId }).eq("id", leadId)

    return res.json({ ok: true, leadId })
  } catch (err) {
    console.error("/api/leads error:", err)
    return res.status(500).json({ ok: false, error: "Your request didn't go through. Please try again." })
  }
})

// PackRocket's logo for emails.
app.use("/brand", express.static(require("path").join(__dirname, "public/brand"), { maxAge: "30d" }))

// "View request" in the mover's email. Opens the request in the PackRocket app. If the mover is
// signed out, the app asks them to sign in first, then opens it.
app.get("/open/job/:id", (req, res) => {
  const id = String(req.params.id || "")
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).send("Not found")
  const app = `packrocket://job/${id}`
  res.set("content-type", "text/html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Open in PackRocket</title>
<body style="font-family:-apple-system,system-ui,sans-serif;max-width:420px;margin:0 auto;padding:40px 24px;text-align:center;color:#10261A">
<h2>Opening PackRocket…</h2><p style="color:#3B4A41">If nothing happens, tap the button.</p>
<a href="${app}" style="display:inline-block;margin-top:12px;background:#00853E;color:#fff;text-decoration:none;font-weight:700;padding:14px 28px;border-radius:12px">Open the request</a>
<p style="color:#7A8A80;font-size:14px;margin-top:24px">Don't have the app on this phone? Install PackRocket, sign in as a mover, and the request is in your Requests tab.</p>
<script>location.href=${JSON.stringify(app)}</script></body>`)
})

// The mover opened a request: it's no longer new. Only the mover it was sent to can mark it.
app.post("/api/leads/:id/seen", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: prof } = await supabase.from("profiles").select("id").ilike("email", likeExact(user.email)).maybeSingle()
    if (!prof?.id) return res.status(403).json({ ok: false, error: "That request belongs to another mover." })
    await supabase.from("leads").update({ mover_seen_at: new Date().toISOString() }).eq("id", req.params.id).eq("mover_id", prof.id).is("mover_seen_at", null)
    return res.json({ ok: true })
  } catch (err) { console.error("/api/leads/:id/seen error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// How many requests the signed-in mover hasn't opened yet (the Requests tab badge).
app.get("/api/mover/unread", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: prof } = await supabase.from("profiles").select("id").ilike("email", likeExact(user.email)).maybeSingle()
    if (!prof?.id) return res.json({ ok: true, requests: 0, messages: 0 })
    const { count } = await supabase.from("leads").select("id", { count: "exact", head: true }).eq("mover_id", prof.id).is("mover_seen_at", null).eq("status", "sent")
    return res.json({ ok: true, requests: count || 0, messages: await unreadMessages("mover_id", prof.id, "customer") })
  } catch (err) { console.error("/api/mover/unread error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Unread messages from the other side, across this account's own requests only.
async function unreadMessages(col, value, from) {
  const q = supabase.from("leads").select("id")
  const { data: leads } = await (col === "customer_email" ? q.ilike(col, likeExact(value)) : q.eq(col, value)).limit(500)
  const ids = (leads || []).map((l) => l.id)
  if (!ids.length) return 0
  await supabase.from("lead_messages").update({ delivered_at: new Date().toISOString() }).in("lead_id", ids).eq("sender_type", from).is("delivered_at", null)
  // Removed conversations don't count toward the badge.
  const { data: gone } = await supabase.from("thread_state").select("lead_id").in("lead_id", ids).not("hidden_at", "is", null)
  const shown = ids.filter((x) => !(gone || []).some((g) => g.lead_id === x))
  if (!shown.length) return 0
  const { count } = await supabase.from("lead_messages").select("id", { count: "exact", head: true }).in("lead_id", shown).eq("sender_type", from).is("read_at", null)
  return count || 0
}
app.get("/api/customer/unread", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    return res.json({ ok: true, messages: await unreadMessages("customer_email", normalizeEmail(user.email), "mover") })
  } catch (err) { console.error("/api/customer/unread error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

/* ------------------ Booking confirmation email (customer-facing) ------------------
   Called by BookingForm.tsx right after a successful /api/leads submit.
   Sends the customer a confirmation from "The PackRocket Team" saying their
   request went out to the mover, and — if hasAccount is false — nudges them
   to create a free account. This is intentionally best-effort: BookingForm
   doesn't block or fail the booking if this route errors, so it stays
   non-fatal here too (a failed confirmation email should never look like a
   failed booking to the customer). */
app.post("/api/leads/confirm-email", async (req, res) => {
  try {
    const {
      moverId,
      moverName: providedMoverName,
      customerName,
      customerEmail,
      moveDate,
      hasAccount,
    } = req.body || {}

    if (!customerEmail) {
      return res.status(400).json({ ok: false, error: "Missing customerEmail" })
    }

    const normalizedEmail = normalizeEmail(customerEmail)
    let moverName = providedMoverName || "your mover"

    // Fall back to a real lookup if the caller didn't pass a name along —
    // mirrors the profiles -> movers fallback used in /api/leads above.
    if (!providedMoverName && moverId) {
      const { data: moverProfile } = await supabase
        .from("profiles")
        .select("business_name, full_name")
        .eq("id", moverId)
        .maybeSingle()
      if (moverProfile) {
        moverName = moverProfile.business_name || moverProfile.full_name || moverName
      } else {
        const { data: moverRow } = await supabase
          .from("movers")
          .select("name")
          .eq("id", moverId)
          .maybeSingle()
        if (moverRow?.name) moverName = moverRow.name
      }
    }

    // Pull the mover's actual configured response time from the movers
    // table (the public listing row — same field the search results and
    // profile page display), rather than assuming "a few hours" for
    // everyone. moverId here is the profiles.id; the movers table is a
    // separate listing row kept in sync by email, so we try a direct id
    // match first (covers movers rows keyed the same way) and fall back
    // to looking it up by the profile's email.
    let responseTimeRaw = ""
    try {
      const { data: moverListingById } = await supabase
        .from("movers")
        .select("response_time")
        .eq("id", moverId)
        .maybeSingle()
      if (moverListingById?.response_time) {
        responseTimeRaw = moverListingById.response_time
      } else {
        const { data: moverProfileForEmail } = await supabase
          .from("profiles")
          .select("email")
          .eq("id", moverId)
          .maybeSingle()
        if (moverProfileForEmail?.email) {
          const { data: moverListingByEmail } = await supabase
            .from("movers")
            .select("response_time")
            .ilike("email", likeExact(moverProfileForEmail.email))
            .maybeSingle()
          if (moverListingByEmail?.response_time) {
            responseTimeRaw = moverListingByEmail.response_time
          }
        }
      }
    } catch (rtErr) {
      console.error("confirm-email response_time lookup failed (non-fatal):", rtErr?.message)
    }
    const responseTimePhrase = formatResponseTimePhrase(responseTimeRaw)

    const moveDateLabel = moveDate
      ? new Date(`${moveDate}T00:00:00`).toLocaleDateString("en-US", {
          month: "long",
          day: "numeric",
          year: "numeric",
        })
      : "your move date"

    const baseUrl = process.env.PUBLIC_URL || "https://packrocket.co"
    const signupUrl =
      `${baseUrl}/customer-signup?email=${encodeURIComponent(normalizedEmail)}` +
      (customerName ? `&name=${encodeURIComponent(customerName)}` : "")

    const signupBlockHtml = hasAccount
      ? ""
      : `
          <tr>
            <td style="padding:20px 32px 0;">
              <div style="border:1.5px solid #1F8052;background:#F0F9F4;border-radius:14px;padding:18px 20px;">
                <div style="font-size:14px;font-weight:600;color:#111827;margin-bottom:6px;">
                  Don't lose track of this request
                </div>
                <p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:#4B5563;">
                  You sent this as a guest. Create a free PackRocket account to see this
                  request anytime, message your mover directly, and save movers for later.
                  No credit card required.
                </p>
                <a href="${signupUrl}"
                   style="display:inline-block;background:#1F8052;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 22px;border-radius:10px;">
                  Create a free account
                </a>
              </div>
            </td>
          </tr>`

    const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background:#F7F8FA;font-family:-apple-system,BlinkMacSystemFont,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F8FA;padding:32px 0;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #E5E7EB;">
          <tr>
            <td style="padding:32px 32px 0;text-align:center;">
              <div style="font-size:19px;font-weight:600;color:#1F8052;letter-spacing:-0.01em;">PackRocket</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 32px 0;text-align:center;">
              <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto;">
                <tr>
                  <td width="64" height="64" align="center" valign="middle" bgcolor="#4CAF82" style="width:64px;height:64px;border-radius:50%;background:#4CAF82;font-size:30px;line-height:64px;color:#ffffff;font-family:Arial,Helvetica,sans-serif;">&#10003;</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px 0;text-align:center;">
              <h1 style="margin:0;font-size:21px;font-weight:600;color:#111827;">Your move request was sent!</h1>
              <p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:#6B7280;">
                Hi ${customerName || "there"}, we sent your request to
                <strong style="font-weight:600;color:#111827;">${moverName}</strong> for your move
                on <strong style="font-weight:600;color:#111827;">${moveDateLabel}</strong>. They typically respond ${responseTimePhrase}.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 0;">
              <div style="border:1px solid #E5E7EB;border-radius:14px;padding:18px 20px;">
                <div style="font-size:13px;font-weight:600;color:#111827;margin-bottom:10px;">What happens next</div>
                <p style="margin:0;font-size:13.5px;line-height:1.7;color:#4B5563;">
                  ${moverName} will review your request and reach out directly by phone or email
                  to confirm availability and pricing. There's no payment required to send a request.
                </p>
              </div>
            </td>
          </tr>
          ${signupBlockHtml}
          <tr>
            <td style="padding:28px 32px 32px;text-align:center;">
              <p style="margin:0;font-size:12.5px;color:#9CA3AF;line-height:1.6;">
                Thanks for using PackRocket to find your mover.<br />— The PackRocket Team
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

    const text =
      `Hi ${customerName || "there"},\n\n` +
      `Your move request was sent to ${moverName} for your move on ${moveDateLabel}. ` +
      `They typically respond ${responseTimePhrase}.\n\n` +
      `${moverName} will review your request and reach out directly by phone or email ` +
      `to confirm availability and pricing. There's no payment required to send a request.\n\n` +
      (hasAccount
        ? ""
        : `Since you sent this as a guest, create a free PackRocket account to keep track of ` +
          `this request, message your mover, and save movers for later:\n${signupUrl}\n\n`) +
      `– The PackRocket Team\nhttps://packrocket.co`

    await resend.emails.send({
      from: "PackRocket <noreply@packrocket.co>",
      to: [normalizedEmail],
      subject: `Your move request was sent to ${moverName}`,
      text,
      html,
    })

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/leads/confirm-email error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Message a mover -------------------- */

app.post("/api/message", async (req, res) => {
  // Retired: messages now go through a request's chat, which opens after the customer connects.
  // Set LEGACY_MESSAGE_ROUTE=on in Render only if the old website still needs it.
  if (process.env.LEGACY_MESSAGE_ROUTE !== "on") return res.status(410).json({ ok: false, code: "GONE", error: "Send your request in the PackRocket app." })
  try {
    const {
      moverId,
      moverName,
      moverEmail: providedEmail,
      customerName,
      customerPhone,
      customerEmail,
      message,
      pickupCity,
      dropoffCity,
    } = req.body || {}

    if (!customerName || !customerPhone) {
      return res.status(400).json({ ok: false, error: "Missing required fields" })
    }

    // The recipient always comes from our own records, never from the request: otherwise anyone
    // signed in could send email from leads@packrocket.co to any address they chose.
    void providedEmail
    let moverEmail = ""
    if (moverId) {
      const { data: moverRow } = await supabase
        .from("movers")
        .select("email, listed")
        .eq("id", String(moverId))
        .maybeSingle()
      moverEmail = moverRow?.listed ? moverRow.email || "" : ""
    }

    if (!moverEmail) {
      return res.json({ ok: true, note: "Message received but no email found for mover" })
    }

    // Free plan limit check
    let messageMoverPlan = "Free"
    let messageSupabaseMoverId = null
    const { data: moverProfile } = await supabase
      .from("profiles")
      .select("id, plan")
      .ilike("email", likeExact(moverEmail))
      .maybeSingle()
    if (moverProfile) {
      messageMoverPlan = moverProfile.plan || "Free"
      messageSupabaseMoverId = moverProfile.id
    }

    await resend.emails.send({
      from: "PackRocket <leads@packrocket.co>",
      to: [moverEmail],
      bcc: process.env.LEADS_BCC_EMAIL ? [process.env.LEADS_BCC_EMAIL] : undefined,
      subject: `🚛 New message from ${customerName} via PackRocket`,
      text:
        `You have a new message from a customer on PackRocket!\n\n` +
        `────────────────────────\n` +
        `Mover: ${moverName || "N/A"}\n` +
        `Customer: ${customerName}\n` +
        `Phone: ${customerPhone}\n` +
        (pickupCity ? `Pickup: ${pickupCity}\n` : "") +
        (dropoffCity ? `Drop-off: ${dropoffCity}\n` : "") +
        (message ? `\nMessage:\n"${message}"\n` : "") +
        `────────────────────────\n\n` +
        `Reply directly to this customer any time from your PackRocket dashboard — Messages tab, ` +
        `or call/text ${customerPhone}.\n\n` +
        `– The PackRocket Team\nhttps://packrocket.co`,
    })

    // leadId is returned to the client so the message modal can hand it
    // to a conversation thread view (GET/POST /api/leads/:id/messages)
    // immediately after sending, instead of needing a page refresh.
    let leadId = null
    try {
      if (messageSupabaseMoverId) {
        const { data: leadRow, error: leadErr } = await supabase
          .from("leads")
          .insert([{
            mover_id: messageSupabaseMoverId,
            customer_name: customerName,
            customer_phone: customerPhone,
            customer_email: customerEmail || null,
            move_date: null,
            pickup_address: pickupCity || null,
            dropoff_address: dropoffCity || null,
            home_size: null,
            notes: message || null,
            sent_status: "sent",
            sent_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          }])
          .select("id")
          .single()
        if (leadErr) console.error("Lead save error (non-fatal):", leadErr?.message)
        else leadId = leadRow?.id
      }
    } catch (leadErr) {
      console.error("Lead save error (non-fatal):", leadErr?.message)
    }

    // Seed the thread with the opening message so the mover's reply view
    // shows the original text as the first bubble in the conversation.
    if (leadId && message) {
      try {
        await supabase.from("lead_messages").insert([{
          lead_id: leadId,
          sender_type: "customer",
          body: message,
        }])
      } catch (threadErr) {
        console.error("Thread seed error (non-fatal):", threadErr?.message)
      }
    }

    return res.json({ ok: true, leadId })
  } catch (err) {
    console.error("/api/message error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Get messages for a mover -------------------- */

app.get("/api/messages", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: profile } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", email)
      .maybeSingle()

    if (!profile?.id) return res.json({ ok: true, messages: [] })

    let { data: leads, error } = await supabase
      .from("leads")
      .select("id, mover_seen_at, customer_name, customer_phone, customer_email, move_date, pickup_address, dropoff_address, home_size, notes, photo_urls, preferred_time, sent_at, created_at, status, items, offer_pricing, offer_total, offer_rate, offer_hours, offer_window, offer_message, offered_at, booked_at, connected_at")
      .eq("mover_id", profile.id)
      .order("created_at", { ascending: false })
      .limit(500)

    if (error) {
      // Most likely cause: the photo_urls / preferred_time columns
      // haven't been added to the leads table yet (see the migration
      // note above /api/upload-request-photo). Rather than silently
      // returning an empty list — which would hide every request, not
      // just photos — fall back to the old column set so the rest of
      // the dashboard keeps working while that migration is pending.
      console.error("/api/messages leads query error (retrying without photo_urls/preferred_time):", error.message)
      const fallback = await supabase
        .from("leads")
        .select("id, customer_name, customer_phone, customer_email, move_date, pickup_address, dropoff_address, home_size, notes, sent_at, created_at")
        .eq("mover_id", profile.id)
        .order("created_at", { ascending: false })
        .limit(50)
      leads = fallback.data
      error = fallback.error
    }

    if (error) return res.json({ ok: true, messages: [] })

    // Attach thread metadata (last message preview + unread-from-customer
    // count) so the dashboard can show a live conversation snippet and a
    // badge without a second round trip per lead.
    const leadIds = (leads || []).map((l) => l.id)
    let lastByLead = {}
    let unreadByLead = {}
    if (leadIds.length) {
      const { data: threadRows } = await supabase
        .from("lead_messages")
        .select("lead_id, sender_type, body, created_at, read_at")
        .in("lead_id", leadIds)
        .order("created_at", { ascending: true })

      for (const m of threadRows || []) {
        lastByLead[m.lead_id] = m
        if (m.sender_type === "customer" && !m.read_at) {
          unreadByLead[m.lead_id] = (unreadByLead[m.lead_id] || 0) + 1
        }
      }
    }

    const reviewByLead = await reviewsForLeads(leadIds)
    const withThread = (leads || []).map((l) => {
      let photoUrls = []
      try {
        photoUrls = l.photo_urls ? JSON.parse(l.photo_urls) : []
        if (!Array.isArray(photoUrls)) photoUrls = []
      } catch {
        photoUrls = []
      }
      const linked = isConnected(l)
      return {
        ...l,
        customer_phone: linked ? l.customer_phone : "",
        customer_email: linked ? l.customer_email : "",
        connected: linked,
        photo_urls: photoUrls,
        lastMessage: lastByLead[l.id]
          ? { body: lastByLead[l.id].body, senderType: lastByLead[l.id].sender_type, createdAt: lastByLead[l.id].created_at }
          : null,
        unreadCount: unreadByLead[l.id] || 0,
        review: reviewByLead[l.id] || null,
      }
    })

    // Moves this mover took off their own history.
    const { data: gone } = withThread.length ? await supabase.from("thread_state").select("lead_id").eq("user_email", email).in("lead_id", withThread.map((l) => l.id)).not("history_hidden_at", "is", null) : { data: [] }
    const hiddenIds = new Set((gone || []).map((g) => g.lead_id))
    return res.json({ ok: true, messages: withThread.filter((l) => !hiddenIds.has(l.id)) })
  } catch (err) {
    console.error("/api/messages error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ==========================================================================
   TWO-WAY MESSAGE THREADS (lead_messages)

   Requires this table in Supabase (run once):

   create table if not exists lead_messages (
     id uuid primary key default gen_random_uuid(),
     lead_id uuid references leads(id) on delete cascade,
     sender_type text not null check (sender_type in ('customer','mover')),
     body text not null,
     created_at timestamptz not null default now(),
     read_at timestamptz
   );
   create index if not exists lead_messages_lead_id_idx on lead_messages(lead_id);

   A "lead" (created by /api/leads or /api/message) is the conversation —
   every reply from either side is a row here, threaded under that lead.
   Movers keep getting an email for every new customer message; customers
   get an email for every mover reply too, so nobody has to have the app
   open to know they got a response.
   ========================================================================== */

// Loads a lead plus the mover/customer contact info needed to authorize
// a request and to send notification emails.
async function loadLeadWithContacts(leadId) {
  const { data: lead } = await supabase
    .from("leads")
    .select("id, mover_id, customer_name, customer_phone, customer_email, notes, move_date, created_at, status, offer_total, offer_pricing, offer_window, connected_at")
    .eq("id", leadId)
    .maybeSingle()
  if (!lead) return null

  let moverEmail = "", moverName = "Mover"
  const { data: moverProfile } = await supabase
    .from("profiles")
    .select("email, business_name, full_name")
    .eq("id", lead.mover_id)
    .maybeSingle()
  if (moverProfile) {
    moverEmail = moverProfile.email || ""
    moverName = moverProfile.business_name || moverProfile.full_name || "Mover"
  } else {
    const { data: moverRow } = await supabase
      .from("movers")
      .select("email, name")
      .eq("id", lead.mover_id)
      .maybeSingle()
    if (moverRow) {
      moverEmail = moverRow.email || ""
      moverName = moverRow.name || "Mover"
    }
  }

  return { lead, moverEmail, moverName }
}

/* ── Get the full message thread for a lead ──
   Callers identify themselves with ?email=; movers pass their account
   email, customers pass the email tied to the lead. Marks the other
   side's messages as read as a side effect (e.g. mover opening the
   thread marks the customer's messages read, and vice versa). */
app.get("/api/leads/:id/messages", async (req, res) => {
  try {
    const { id } = req.params
    const email = normalizeEmail(req.authEmail || req.query.email)
    if (!id || !email) return res.status(400).json({ ok: false, error: "Missing id or email" })

    const ctx = await loadLeadWithContacts(id)
    if (!ctx) return res.status(404).json({ ok: false, error: "Conversation not found" })
    const { lead, moverEmail, moverName } = ctx

    const isMover = moverEmail && email === moverEmail
    const isCustomer = lead.customer_email && email === normalizeEmail(lead.customer_email)
    if (!isMover && !isCustomer) {
      return res.status(403).json({ ok: false, error: "Not authorized to view this conversation" })
    }

    const { data: rows, error } = await supabase
      .from("lead_messages")
      .select("id, sender_type, body, created_at, read_at, delivered_at")
      .eq("lead_id", id)
      .order("created_at", { ascending: false })
      .limit(300) // the newest 300; a moving conversation is far shorter

    if (error) return res.status(500).json({ ok: false, error: "Failed to load messages" })
    rows?.reverse() // oldest first on screen

    // Mark the counterparty's unread messages as read now that this
    // side has fetched the thread.
    const unreadSenderType = isMover ? "customer" : "mover"
    const unreadIds = (rows || [])
      .filter((m) => m.sender_type === unreadSenderType && !m.read_at)
      .map((m) => m.id)
    const now = new Date().toISOString()
    if (unreadIds.length) {
      await supabase.from("lead_messages").update({ read_at: now }).in("id", unreadIds)
      await supabase.from("lead_messages").update({ delivered_at: now }).in("id", unreadIds).is("delivered_at", null)
    }
    // For the viewer's own messages: sent, delivered or read. "Read" only shows when the other
    // person allows read receipts; otherwise a read message shows as delivered.
    const otherRole = isMover ? "customer" : "mover", otherEmail = isMover ? lead.customer_email : moverEmail
    const otherPrefs = otherEmail ? await getPrefs(otherEmail, otherRole) : prefsDefaults()
    const viewerType = isMover ? "mover" : "customer"
    const shaped = (rows || []).map((m) => ({
      id: m.id, sender_type: m.sender_type, body: m.body, created_at: m.created_at,
      ...(m.sender_type === viewerType ? { status: m.read_at && otherPrefs.readReceipts ? "read" : (m.delivered_at || m.read_at) ? "delivered" : "sent" } : {}),
    }))

    // The mover's truck paint and lettering, so the chat looks like their truck.
    let listing = null, logo = ""
    if (moverEmail) {
      const { data: l } = await supabase.from("movers").select("id, truck_color, truck_font, truck_line1, truck_line2").eq("email", moverEmail).maybeSingle()
      const { data: p } = await supabase.from("profiles").select("logo_url").eq("id", lead.mover_id).maybeSingle()
      listing = l; logo = p?.logo_url || ""
    }
    return res.json({
      ok: true,
      lead: {
        id: lead.id,
        moverName,
        customerName: lead.customer_name,
        customerPhone: isConnected(lead) ? lead.customer_phone : "",
        moveDate: lead.move_date,
        status: lead.status,
        locked: feeRequired() && !isConnected(lead),
        listingId: listing?.id || null,
        truckColor: listing?.truck_color || "",
        truckFont: listing?.truck_font || "",
        truckLine1: listing?.truck_line1 || "",
        truckLine2: listing?.truck_line2 || "",
        moverLogo: logo,
      },
      viewerRole: isMover ? "mover" : "customer",
      closed: ["cancelled", "declined"].includes(lead.status),
      messages: shaped,
    })
  } catch (err) {
    console.error("/api/leads/:id/messages GET error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Post a reply into a lead's thread — used by both the mover
   dashboard and the customer app, distinguished by which email
   matches the lead. ── */
app.post("/api/leads/:id/messages", async (req, res) => {
  try {
    const { id } = req.params
    const { body } = req.body || {}
    const email = req.authEmail || (req.body || {}).email
    const trimmedBody = String(body || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, 2000)
    if (!id || !email || !trimmedBody) {
      return res.status(400).json({ ok: false, error: "Missing id, email, or message body" })
    }

    const ctx = await loadLeadWithContacts(id)
    if (!ctx) return res.status(404).json({ ok: false, error: "Conversation not found" })
    const { lead, moverEmail, moverName } = ctx

    const normalizedEmail = normalizeEmail(email)
    const isMover = moverEmail && normalizedEmail === normalizeEmail(moverEmail)
    const isCustomer = lead.customer_email && normalizedEmail === normalizeEmail(lead.customer_email)
    if (!isMover && !isCustomer) {
      return res.status(403).json({ ok: false, error: "Not authorized to reply in this conversation" })
    }

    const senderType = isMover ? "mover" : "customer"
    // Messaging opens once the customer pays the $1.49 fee to connect.
    if (feeRequired() && !isConnected(lead) && !["cancelled", "declined"].includes(lead.status)) {
      return res.status(403).json({ ok: false, code: "NOT_CONNECTED", error: isMover ? "Messaging opens once the customer connects with you." : `Connect with ${moverName} to message them.` })
    }
    // A cancelled or declined move's chat stays readable but takes no new messages.
    if (["cancelled", "declined"].includes(lead.status)) {
      return res.status(409).json({ ok: false, code: "THREAD_CLOSED", error: "This move was cancelled, so the conversation is closed." })
    }

    const { data: inserted, error } = await supabase
      .from("lead_messages")
      .insert([{ lead_id: id, sender_type: senderType, body: trimmedBody }])
      .select("id, sender_type, body, created_at")
      .single()

    if (error) return res.status(500).json({ ok: false, error: "Failed to send message" })

    // Bump sent_status so mover-side lead lists reflect an active thread.
    await supabase.from("leads").update({ sent_status: "sent" }).eq("id", id)
    const preview = trimmedBody.length > 90 ? trimmedBody.slice(0, 87) + "…" : trimmedBody
    if (senderType === "mover") sendPush(lead.customer_email, `${moverName} sent you a message.`, preview, `/thread?lead=${id}`, "messages", "customer")
    else sendPush(moverEmail, `${String(lead.customer_name || "Your customer").split(" ")[0]} sent you a message.`, preview, `/thread?lead=${id}`, "messages", "mover")

    // Email the OTHER party so nobody has to keep the app open to
    // know they got a reply — mover replies email the customer,
    // customer replies (still) email the mover, same as before.
    try {
      const wantsEmail = async (to, role) => (await getPrefs(to, role)).email.messages
      if (senderType === "mover" && lead.customer_email && (await wantsEmail(lead.customer_email, "customer"))) {
        await resend.emails.send({
          from: "PackRocket <leads@packrocket.co>",
          to: [lead.customer_email],
          subject: `💬 New reply from ${moverName} on PackRocket`,
          text:
            `${moverName} replied to your move request on PackRocket:\n\n` +
            `"${trimmedBody}"\n\n` +
            `Log in to PackRocket and open Messages to reply.\n\n` +
            `– The PackRocket Team\nhttps://packrocket.co`,
        })
      } else if (senderType === "customer" && moverEmail && (await wantsEmail(moverEmail, "mover"))) {
        await resend.emails.send({
          from: "PackRocket <leads@packrocket.co>",
          to: [moverEmail],
          bcc: process.env.LEADS_BCC_EMAIL ? [process.env.LEADS_BCC_EMAIL] : undefined,
          subject: `💬 New reply from ${lead.customer_name} on PackRocket`,
          text:
            `${lead.customer_name} replied to your conversation on PackRocket:\n\n` +
            `"${trimmedBody}"\n\n` +
            `Reply any time from your PackRocket dashboard — Messages tab, ` +
            `or call/text ${lead.customer_phone}.\n\n` +
            `– The PackRocket Team\nhttps://packrocket.co`,
        })
      }
    } catch (emailErr) {
      console.error("Reply notification email failed (non-fatal):", emailErr?.message)
    }

    return res.json({ ok: true, message: inserted })
  } catch (err) {
    console.error("/api/leads/:id/messages POST error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ==========================================================================
   OFFERS AND BOOKINGS (used by the PackRocket app)

   A request moves through: sent -> offered -> booked, or ends as declined
   or cancelled. The mover answers with an offer (day confirmed, price and
   arrival window) or declines; the customer books the offer or cancels.

   BOOKING_FEE_REQUIRED=true makes /book refuse until the booking-fee
   payment is wired in. Left unset, bookings go through with no fee so
   the app can be tested end to end.
   ========================================================================== */

async function leadForActor(req, res, role) {
  const email = normalizeEmail(req.authEmail || (REQUIRE_AUTH ? "" : (req.body && req.body.email)) || "")
  if (!email) { res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." }); return null }
  const ctx = await loadLeadWithContacts(req.params.id)
  if (!ctx) { res.status(404).json({ ok: false, error: "Request not found" }); return null }
  const isMover = !!ctx.moverEmail && normalizeEmail(ctx.moverEmail) === email
  const isCustomer = !!ctx.lead.customer_email && normalizeEmail(ctx.lead.customer_email) === email
  if ((role === "mover" && !isMover) || (role === "customer" && !isCustomer)) {
    res.status(403).json({ ok: false, error: "This request belongs to a different account." })
    return null
  }
  return ctx
}

async function notify(to, subject, text) {
  if (!to) return
  try {
    await resend.emails.send({ from: "PackRocket <leads@packrocket.co>", to: [to], subject, text })
  } catch (e) {
    console.error("Notification email failed (non-fatal):", e?.message)
  }
}

const usd = (n) => "$" + Math.round(Number(n)).toLocaleString("en-US")

/* Mover answers a request with a price. Can be sent again to revise it. */
app.post("/api/leads/:id/offer", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "mover")
    if (!ctx) return
    const { lead, moverName } = ctx
    if (!["sent", "offered"].includes(lead.status || "sent")) {
      return res.status(409).json({ ok: false, error: `This request is already ${lead.status}.` })
    }
    const { pricing, total, rate, hours, window, message } = req.body || {}
    if (!["hourly", "fixed"].includes(pricing)) return res.status(400).json({ ok: false, error: "pricing must be hourly or fixed" })
    const r = Number(rate), h = Number(hours)
    let t = Number(total)
    if (pricing === "hourly") {
      if (!(r > 0 && r < 10000) || !(h > 0 && h <= 24)) return res.status(400).json({ ok: false, error: "Enter an hourly rate and hours" })
      t = Math.round(r * h * 100) / 100
    } else if (!(t > 0 && t < 100000)) {
      return res.status(400).json({ ok: false, error: "Enter a price" })
    }
    const update = {
      status: "offered",
      offer_pricing: pricing,
      offer_total: t,
      offer_rate: pricing === "hourly" ? r : null,
      offer_hours: pricing === "hourly" ? h : null,
      offer_window: String(window || "").slice(0, 40) || null,
      offer_message: String(message || "").trim().slice(0, 1000) || null,
      offered_at: new Date().toISOString(),
    }
    const { error } = await supabase.from("leads").update(update).eq("id", lead.id)
    if (error) return res.status(500).json({ ok: false, error: "Couldn't save the offer" })
    sendPush(lead.customer_email, `${moverName} accepted your moving request`, `They sent you a pricing offer${t ? ` of ${usd(t)}` : ""}. Tap to review it.`, `/request/${lead.id}`, "offers", "customer")
    await notifyPref(lead.customer_email, "customer", "offers", `${moverName} can take your move`,
      `${moverName} answered your PackRocket request for ${lead.move_date}.\n\n` +
      `Price: ${pricing === "hourly" ? `${usd(r)} an hour, about ${h} hours (about ${usd(t)})` : `${usd(t)} fixed`}\n` +
      (update.offer_window ? `Arrival: ${update.offer_window}\n` : "") +
      `\nOpen the PackRocket app to connect with them.\n\n– The PackRocket Team`)
    return res.json({ ok: true, status: "offered" })
  } catch (err) {
    console.error("/api/leads/:id/offer error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* Mover says no. */
app.post("/api/leads/:id/decline", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "mover")
    if (!ctx) return
    const { lead, moverName } = ctx
    if (!["sent", "offered"].includes(lead.status || "sent")) {
      return res.status(409).json({ ok: false, error: `This request is already ${lead.status}.` })
    }
    await supabase.from("leads").update({ status: "declined", decided_at: new Date().toISOString() }).eq("id", lead.id)
    sendPush(lead.customer_email, `${moverName} can't take your move`, "Tap to find another mover.", `/request/${lead.id}`, "offers", "customer")
    await notifyPref(lead.customer_email, "customer", "offers", `${moverName} can't take your move`,
      `${moverName} isn't available for your move on ${lead.move_date}. Open PackRocket to ask another mover.\n\n– The PackRocket Team`)
    return res.json({ ok: true, status: "declined" })
  } catch (err) {
    console.error("/api/leads/:id/decline error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* Customer books the mover's offer. */
/* -------------------- Booking: the customer pays the PackRocket fee, then the move is booked ----------
   1. The customer accepts an offer: the app asks for a Stripe Checkout page for the fee.
   2. They pay there (card or Apple Pay). Stripe tells us (webhook) and the app asks us to check (confirm).
   3. Only once Stripe says the payment is paid is the move booked, once, and both sides told.
   Turning the fee off (BOOKING_FEE_REQUIRED=false) books without payment, for testing only. */
const FEE_CENTS = 149
// Paying the $1.49 fee connects the customer and the mover: it opens messaging and calling between
// them. It doesn't book the move or hold a date. Hiring the mover is a separate, free step (/hire).
const isConnected = (l) => !!l && (!!l.connected_at || ["booked", "completed"].includes(l.status))
const feeRequired = () => process.env.BOOKING_FEE_REQUIRED !== "false"
const API_BASE = () => process.env.API_PUBLIC_URL || "https://packrocket-api.onrender.com"

async function finalizeConnect(leadId, session) {
  if (!leadId) return { connected: false }
  const paid = !session || (session.payment_status === "paid" && session.metadata?.lead_id === leadId && Number(session.amount_total) >= FEE_CENTS)
  if (!paid) return { connected: false }
  const now = new Date().toISOString()
  // Only once: a second webhook or a second confirm finds connected_at already set and does nothing.
  const { data: rows, error } = await supabase.from("leads")
    .update({ connected_at: now, booking_fee_cents: session ? Number(session.amount_total) : 0, booking_payment_id: session ? String(session.payment_intent || session.id) : null })
    .eq("id", leadId).is("connected_at", null).in("status", ["sent", "offered"]).select("id")
  if (error) { console.error("Connect update failed:", error.message); return { connected: false } }
  if (!rows?.length) {
    const { data: l } = await supabase.from("leads").select("status, connected_at").eq("id", leadId).maybeSingle()
    return { connected: isConnected(l), already: true }
  }
  const ctx = await loadLeadWithContacts(leadId)
  if (ctx) {
    const { lead, moverEmail, moverName } = ctx, first = String(lead.customer_name || "Your customer").split(" ")[0]
    await notifyInApp(lead.customer_email, "connected", `You're connected with ${moverName}`, "Message or call them in PackRocket.", `/request/${lead.id}`, "customer")
    await notifyInApp(moverEmail, "connected", `${first} connected with you`, "You can message and call them now.", `/job/${lead.id}`, "mover")
    await notifyPref(moverEmail, "mover", "bookings", `${first} connected with you on PackRocket`, `${first} connected with you about their move on ${prettyMoveDate(lead.move_date)}. You can message and call them in the PackRocket app now.\n\nThey haven't hired you yet. If they do, you'll get another message.\n\n– PackRocket`)
  }
  return { connected: true }
}

// Hiring: the customer accepts the mover's offer. Free, and only after they're connected.
async function finalizeHire(leadId) {
  const now = new Date().toISOString()
  const { data: rows, error } = await supabase.from("leads")
    .update({ status: "booked", booked_at: now, decided_at: now })
    .eq("id", leadId).eq("status", "offered").select("id")
  if (error) { console.error("Hire update failed:", error.message); return { booked: false } }
  if (!rows?.length) {
    const { data: l } = await supabase.from("leads").select("status").eq("id", leadId).maybeSingle()
    return { booked: l?.status === "booked", already: true }
  }
  const ctx = await loadLeadWithContacts(leadId)
  if (ctx) {
    const { lead, moverEmail, moverName } = ctx, first = String(lead.customer_name || "Your customer").split(" ")[0], when = prettyMoveDate(lead.move_date)
    try { await supabase.from("lead_messages").insert([{ lead_id: lead.id, sender_type: "customer", body: `I'd like to hire you for ${when}${lead.offer_window ? `, ${lead.offer_window}` : ""}.` }]) } catch {}
    await notifyInApp(lead.customer_email, "booked", `You hired ${moverName}`, `For ${when}${lead.offer_window ? `, ${lead.offer_window}` : ""}. You'll pay them directly.`, `/request/${lead.id}`, "customer")
    await notifyInApp(moverEmail, "booked", `${first} hired you`, `For ${when}${lead.offer_window ? `, ${lead.offer_window}` : ""}.`, `/job/${lead.id}`, "mover")
    await notify(lead.customer_email, `You hired ${moverName}`, `You hired ${moverName} for ${when}${lead.offer_window ? `, ${lead.offer_window}` : ""}${lead.offer_total ? ` at their price of ${usd(lead.offer_total)}` : ""}. You'll pay them directly.\n\nMessage them in the PackRocket app.\n\n– PackRocket`)
    await notify(moverEmail, `Hired: ${first} on ${when}`, `${first} accepted your offer for ${when}${lead.offer_total ? ` at ${usd(lead.offer_total)}` : ""}.\n\nIt's on your calendar in the PackRocket app.\n\n– PackRocket`)
  }
  return { booked: true }
}

// Step 1: the fee's payment page. An open page is reused, so the customer can't be charged twice.
app.post("/api/leads/:id/checkout", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    const { lead, moverName } = ctx
    if (isConnected(lead)) return res.json({ ok: true, connected: true })
    if (lead.status !== "offered") return res.status(409).json({ ok: false, error: `Wait for ${moverName}'s price first.` })
    if (!feeRequired()) { await finalizeConnect(lead.id, null); return res.json({ ok: true, connected: true }) }
    const { data: row } = await supabase.from("leads").select("booking_checkout_id").eq("id", lead.id).maybeSingle()
    if (row?.booking_checkout_id) {
      const old = await stripe.checkout.sessions.retrieve(row.booking_checkout_id).catch(() => null)
      if (old?.payment_status === "paid") { const r = await finalizeConnect(lead.id, old); return res.json({ ok: true, connected: r.connected }) }
      if (old?.status === "open" && old.url) return res.json({ ok: true, url: old.url })
    }
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: FEE_CENTS, product_data: { name: "PackRocket service fee", description: `Opens chat and calling with ${moverName}` } } }],
      customer_email: lead.customer_email || undefined,
      metadata: { kind: "booking_fee", lead_id: lead.id },
      payment_intent_data: { metadata: { kind: "booking_fee", lead_id: lead.id } },
      success_url: `${API_BASE()}/open/request/${lead.id}`,
      cancel_url: `${API_BASE()}/open/request/${lead.id}`,
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    }, { idempotencyKey: `connect-fee-${lead.id}-${Math.floor(Date.now() / (31 * 60 * 1000))}` })
    await supabase.from("leads").update({ booking_checkout_id: session.id }).eq("id", lead.id)
    return res.json({ ok: true, url: session.url })
  } catch (err) {
    console.error("/api/leads/:id/checkout error:", err?.message)
    return res.status(500).json({ ok: false, error: "We couldn't open the payment page. Please try again." })
  }
})

// Step 2: back from the payment page. We ask Stripe ourselves; the app's word isn't enough.
app.post("/api/leads/:id/confirm-payment", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    if (isConnected(ctx.lead)) return res.json({ ok: true, connected: true, booked: ctx.lead.status === "booked" })
    const { data: row } = await supabase.from("leads").select("booking_checkout_id").eq("id", ctx.lead.id).maybeSingle()
    if (!row?.booking_checkout_id) return res.json({ ok: true, connected: false, booked: false })
    const session = await stripe.checkout.sessions.retrieve(row.booking_checkout_id)
    const r = await finalizeConnect(ctx.lead.id, session)
    return res.json({ ok: true, connected: r.connected, booked: false, paid: session.payment_status === "paid" })
  } catch (err) {
    console.error("/api/leads/:id/confirm-payment error:", err?.message)
    return res.status(500).json({ ok: false, error: "We couldn't check your payment. If you paid, you'll be connected in a minute." })
  }
})

// Hire the mover: accept their offer. Free, and only once the customer is connected with them.
app.post("/api/leads/:id/hire", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    const { lead, moverName } = ctx
    if (lead.status === "booked") return res.json({ ok: true, status: "booked" })
    if (lead.status !== "offered") return res.status(409).json({ ok: false, error: `There's no offer from ${moverName} to accept.` })
    if (feeRequired() && !isConnected(lead)) return res.status(402).json({ ok: false, code: "NOT_CONNECTED", error: `Connect with ${moverName} first.` })
    // Don't accept a day the mover's crews have filled since the offer.
    if (lead.move_date) {
      const c = await closedDays(lead.mover_id, lead.move_date, lead.move_date)
      if (c.full.includes(lead.move_date)) return res.status(409).json({ ok: false, code: "DATE_FULL", error: `${moverName} has no more room that day now. Message them to pick another date.` })
    }
    const r = await finalizeHire(lead.id)
    return res.json({ ok: true, status: r.booked ? "booked" : lead.status })
  } catch (err) {
    console.error("/api/leads/:id/hire error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

// The old one-tap booking, kept for older app versions: it now hires, so it needs a connection too.
app.post("/api/leads/:id/book", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    if (ctx.lead.status === "booked") return res.json({ ok: true, status: "booked" })
    if (ctx.lead.status !== "offered") return res.status(409).json({ ok: false, error: "There's no offer to accept yet." })
    if (feeRequired() && !isConnected(ctx.lead)) return res.status(402).json({ ok: false, code: "NOT_CONNECTED", error: "Connect with the mover first." })
    const r = await finalizeHire(ctx.lead.id)
    return res.json({ ok: true, status: r.booked ? "booked" : ctx.lead.status })
  } catch (err) {
    console.error("/api/leads/:id/book error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

// Where the payment page sends people back to: straight into the app.
for (const [path, target] of [["booked", (id) => `packrocket://booked?lead=${id}`], ["request", (id) => `packrocket://request/${id}`]]) {
  app.get(`/open/${path}/:id`, (req, res) => {
    const id = String(req.params.id || "")
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).send("Not found")
    const url = target(id)
    res.set("content-type", "text/html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Back to PackRocket</title><body style="font-family:-apple-system,system-ui,sans-serif;max-width:420px;margin:0 auto;padding:40px 24px;text-align:center;color:#10261A"><h2>Back to PackRocket…</h2><a href="${url}" style="display:inline-block;margin-top:12px;background:#00853E;color:#fff;text-decoration:none;font-weight:700;padding:14px 28px;border-radius:12px">Open PackRocket</a><script>location.href=${JSON.stringify(url)}</script></body>`)
  })
}

/* Customer cancels a request or a booking. */
app.post("/api/leads/:id/cancel", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    const { lead, moverEmail } = ctx
    if (!["sent", "offered", "booked"].includes(lead.status || "sent")) {
      return res.status(409).json({ ok: false, error: `This request is already ${lead.status}.` })
    }
    await supabase.from("leads").update({ status: "cancelled", decided_at: new Date().toISOString() }).eq("id", lead.id)
    sendPush(moverEmail, "A move was canceled", `${String(lead.customer_name || "A customer").split(" ")[0]} canceled the move on ${prettyMoveDate(lead.move_date)}.`, `/job/${lead.id}`, "cancellations", "mover")
    await notifyPref(moverEmail, "mover", "cancellations", `Canceled: ${lead.customer_name} on ${lead.move_date}`,
      `${lead.customer_name} canceled their ${lead.status === "booked" ? "move" : "request"} for ${lead.move_date}. That day is open again.\n\n– The PackRocket Team`)
    return res.json({ ok: true, status: "cancelled" })
  } catch (err) {
    console.error("/api/leads/:id/cancel error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* Mover deletes their account from the app (Apple requires in-app deletion).
   Removes the public listing and the sign-in; the profile row goes with the
   sign-in. Past requests stay so customers keep their history. */
app.post("/api/mover/delete-account", async (req, res) => {
  try {
    const email = normalizeEmail(req.authEmail || req.body?.email || "")
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    const { data: profile } = await supabase.from("profiles").select("id").eq("email", email).maybeSingle()
    if (!profile?.id) return res.status(404).json({ ok: false, error: "Account not found" })
    await supabase.from("movers").delete().ilike("email", likeExact(email))
    const { error } = await supabase.auth.admin.deleteUser(profile.id)
    if (error) return res.status(500).json({ ok: false, error: "Couldn't delete the account. Email support@packrocket.co." })
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/mover/delete-account error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ---------- VERIFIED REVIEWS ----------
   Only a customer whose booked move day has come can review that move,
   once per move (they can edit it). The mover can answer it publicly. */
const todayCT = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date())
const shortName = (n) => { const p = String(n || "").trim().split(/\s+/); return p[0] ? p[0] + (p[1] ? ` ${p[1][0].toUpperCase()}.` : "") : "Customer" }
const reviewOut = (r) => r && ({ id: r.id, rating: r.rating, comment: r.comment || "", customerName: r.customer_name, createdAt: r.created_at, moveDate: r.move_date, verified: !!r.verified, moverReply: r.mover_reply || "", moverRepliedAt: r.mover_replied_at || null })
async function reviewsForLeads(ids) {
  if (!ids?.length) return {}
  const { data } = await supabase.from("reviews").select("id, lead_id, rating, comment, customer_name, created_at, move_date, verified, mover_reply, mover_replied_at").in("lead_id", ids)
  return Object.fromEntries((data || []).map((r) => [r.lead_id, reviewOut(r)]))
}
async function syncMoverRating(moverId) {
  const { data } = await supabase.from("reviews").select("rating").eq("mover_id", moverId)
  if (!data?.length) return
  const avg = data.reduce((s, r) => s + r.rating, 0) / data.length
  await supabase.from("movers").update({ rating: parseFloat(avg.toFixed(1)) }).eq("id", moverId)
}

app.post("/api/leads/:id/review", async (req, res) => {
  try {
    const ctx = await leadForActor(req, res, "customer")
    if (!ctx) return
    const { lead, moverEmail, moverName } = ctx
    if (!["booked", "completed"].includes(lead.status)) return res.status(409).json({ ok: false, error: "You can review a mover after a move you hired them for." })
    if (!lead.move_date || lead.move_date > todayCT()) return res.status(409).json({ ok: false, error: "You can leave a review once your move day comes." })
    const rating = Math.round(Number(req.body?.rating))
    if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ ok: false, error: "Pick 1 to 5 stars." })
    const comment = String(req.body?.comment || "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, 1000)
    const { data: listing } = await supabase.from("movers").select("id").ilike("email", likeExact(normalizeEmail(moverEmail || ""))).maybeSingle()
    if (!listing?.id) return res.status(404).json({ ok: false, error: "This mover's profile is no longer on PackRocket." })
    const { data: customer } = await supabase.from("customers").select("id, full_name").ilike("email", likeExact(normalizeEmail(lead.customer_email))).maybeSingle()
    const { data: existing } = await supabase.from("reviews").select("id").eq("lead_id", lead.id).maybeSingle()
    const row = { rating, comment }
    const { data: saved, error } = existing
      ? await supabase.from("reviews").update(row).eq("id", existing.id).select("*").single()
      : await supabase.from("reviews").insert([{ ...row, mover_id: listing.id, lead_id: lead.id, customer_id: customer?.id || null, customer_name: shortName(customer?.full_name || lead.customer_name), verified: true, move_date: lead.move_date, created_at: new Date().toISOString() }]).select("*").single()
    if (error) return res.status(500).json({ ok: false, error: "We couldn't save your review. Try again." })
    await syncMoverRating(listing.id).catch((e) => console.error("Rating sync failed:", e?.message))
    if (!existing) await notify(moverEmail, `${shortName(lead.customer_name)} left you a ${rating}-star review`, `${shortName(lead.customer_name)} reviewed your move on ${prettyMoveDate(lead.move_date)}:\n\n${"★".repeat(rating)}${"☆".repeat(5 - rating)}\n${comment || "(no comment)"}\n\nYou can reply from the PackRocket app. Your reply shows under the review.`)
    return res.json({ ok: true, review: reviewOut(saved) })
  } catch (err) {
    console.error("/api/leads/:id/review error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* The mover answers a review on their own listing. Shows publicly under it. */
app.post("/api/reviews/:id/reply", async (req, res) => {
  try {
    const email = normalizeEmail(req.authEmail || req.body?.email || "")
    const reply = String(req.body?.reply || "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, 600)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    const { data: review } = await supabase.from("reviews").select("id, mover_id").eq("id", req.params.id).maybeSingle()
    if (!review) return res.status(404).json({ ok: false, error: "Review not found" })
    const { data: listing } = await supabase.from("movers").select("id").ilike("email", likeExact(email)).maybeSingle()
    if (!listing || String(listing.id) !== String(review.mover_id)) return res.status(403).json({ ok: false, error: "You can only reply to reviews of your own business." })
    const { data: saved, error } = await supabase.from("reviews").update({ mover_reply: reply || null, mover_replied_at: reply ? new Date().toISOString() : null }).eq("id", review.id).select("*").single()
    if (error) return res.status(500).json({ ok: false, error: "We couldn't save your reply. Try again." })
    return res.json({ ok: true, review: reviewOut(saved) })
  } catch (err) {
    console.error("/api/reviews/:id/reply error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* The day after a booked move, email the customer once asking for a review. */
async function sendReviewReminders() {
  const today = todayCT(), since = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10)
  const { data: due } = await supabase.from("leads").select("id, mover_id, customer_name, customer_email, move_date")
    .eq("status", "booked").lt("move_date", today).gte("move_date", since).is("review_reminded_at", null).limit(50)
  if (!due?.length) return 0
  const reviewed = await reviewsForLeads(due.map((l) => l.id))
  let sent = 0
  for (const l of due) {
    await supabase.from("leads").update({ review_reminded_at: new Date().toISOString() }).eq("id", l.id)
    if (reviewed[l.id] || !l.customer_email) continue
    const ctx = await loadLeadWithContacts(l.id)
    const name = ctx?.moverName || "your mover"
    await notifyPref(l.customer_email, "customer", "reminders", `How did ${name} do?`, `Hi ${String(l.customer_name || "").split(" ")[0] || "there"},\n\nHope the move went well. How did ${name} do?\n\nOpen the PackRocket app, go to Moves, and tap your move to leave a star rating and a few words. It takes under a minute, and it helps other people pick a good crew.\n\n– The PackRocket Team`)
    sent++
  }
  return sent
}
// The day before a booked move, both sides get a reminder (once).
async function sendMoveReminders() {
  const d = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
  const { data: leads } = await supabase.from("leads").select("id").eq("status", "booked").eq("move_date", d).is("move_reminded_at", null).limit(100)
  let n = 0
  for (const { id } of leads || []) {
    const { data: claimed } = await supabase.from("leads").update({ move_reminded_at: new Date().toISOString() }).eq("id", id).is("move_reminded_at", null).select("id")
    if (!claimed?.length) continue
    const ctx = await loadLeadWithContacts(id)
    if (!ctx) continue
    const { lead, moverEmail, moverName } = ctx, at = lead.offer_window ? `, ${lead.offer_window}` : ""
    await notifyInApp(lead.customer_email, "move_reminder", "Your move is tomorrow", `${moverName} is coming tomorrow${at}.`, `/request/${id}`, "customer")
    await notifyInApp(moverEmail, "move_reminder", "You have a move tomorrow", `${String(lead.customer_name || "Your customer").split(" ")[0]}'s move is tomorrow${at}.`, `/job/${id}`, "mover")
    n++
  }
  return n
}
setTimeout(() => sendMoveReminders().catch((e) => console.error("Move reminders failed:", e?.message)), 90_000)
setInterval(() => sendMoveReminders().catch((e) => console.error("Move reminders failed:", e?.message)), 60 * 60_000)
setTimeout(() => sendReviewReminders().catch((e) => console.error("Review reminders failed:", e?.message)), 60_000)
setInterval(() => sendReviewReminders().catch((e) => console.error("Review reminders failed:", e?.message)), 60 * 60_000)
// Lets an outside scheduler wake the server and send reminders: GET /api/cron/review-reminders?key=CRON_SECRET
app.get("/api/cron/review-reminders", async (req, res) => {
  if (!process.env.CRON_SECRET || req.query.key !== process.env.CRON_SECRET) return res.status(404).json({ ok: false })
  try { return res.json({ ok: true, sent: await sendReviewReminders(), moveReminders: await sendMoveReminders() }) } catch (e) { return res.status(500).json({ ok: false }) }
})

/* -------------------- Submit a review -------------------- */

app.post("/api/reviews", async (req, res) => {
  try {
    const { moverId, customerId, customerName, rating, comment } = req.body || {}
    if (!moverId || !customerName || !rating) {
      return res.status(400).json({ ok: false, error: "Missing required fields" })
    }
    if (rating < 1 || rating > 5) {
      return res.status(400).json({ ok: false, error: "Rating must be 1-5" })
    }

    const { data, error } = await supabase
      .from("reviews")
      .insert([{
        mover_id: moverId,
        customer_id: customerId || null,
        customer_name: customerName,
        rating: Number(rating),
        comment: comment || "",
        created_at: new Date().toISOString(),
      }])
      .select("id")
      .single()

    if (error) {
      console.error("review save error:", error?.message)
      return res.status(500).json({ ok: false, error: "Couldn't save your review. Please try again." })
    }

    // Update average rating in movers table
    try {
      const { data: allReviews } = await supabase
        .from("reviews")
        .select("rating")
        .eq("mover_id", moverId)

      if (allReviews?.length) {
        const avg = allReviews.reduce((s, r) => s + r.rating, 0) / allReviews.length
        await supabase
          .from("movers")
          .update({ rating: parseFloat(avg.toFixed(1)) })
          .eq("id", moverId)
      }
    } catch (ratingErr) {
      console.error("Rating sync failed:", ratingErr?.message)
    }

    return res.json({ ok: true, reviewId: data?.id })
  } catch (err) {
    console.error("/api/reviews error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Get reviews for a mover -------------------- */

app.get("/api/reviews/:moverId", async (req, res) => {
  try {
    const { moverId } = req.params
    if (!moverId) return res.status(400).json({ ok: false, error: "Missing moverId" })

    const { data, error } = await supabase
      .from("reviews")
      .select("id, customer_id, customer_name, rating, comment, created_at, verified, move_date, mover_reply, mover_replied_at")
      .eq("mover_id", moverId)
      .order("created_at", { ascending: false })
      .limit(50)

    if (error) return res.json({ ok: true, reviews: [] })

    // Pull avatars for any reviews that are linked to a real customer
    // account, so the review can show the reviewer's actual photo.
    const customerIds = [...new Set((data || []).map((r) => r.customer_id).filter(Boolean))]
    let avatarsById = {}
    if (customerIds.length) {
      const { data: customerRows } = await supabase
        .from("customers")
        .select("id, avatar_url")
        .in("id", customerIds)
      avatarsById = Object.fromEntries((customerRows || []).map((c) => [c.id, c.avatar_url]))
    }
    const reviewsWithAvatars = (data || []).map((r) => ({
      ...r,
      customerAvatarUrl: r.customer_id ? avatarsById[r.customer_id] || "" : "",
    }))

    const avg = data?.length ? data.reduce((s, r) => s + r.rating, 0) / data.length : 0

    return res.json({ ok: true, reviews: reviewsWithAvatars, averageRating: parseFloat(avg.toFixed(1)), totalReviews: data?.length || 0 })
  } catch (err) {
    console.error("/api/reviews/:moverId error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Forgot password -------------------- */

app.post("/api/forgot-password", async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const normalizedEmail = normalizeEmail(email)
    const baseUrl = process.env.PUBLIC_URL || "https://packrocket.co"

    const { data, error } = await supabase.auth.admin.generateLink({
      type: "recovery",
      email: normalizedEmail,
      options: { redirectTo: `${baseUrl}/reset-password` },
    })

    if (error) return res.json({ ok: true })

    const resetLink = data?.properties?.action_link || data?.action_link || ""

    if (resetLink) {
      await resend.emails.send({
        from: "PackRocket <noreply@packrocket.co>",
        to: [normalizedEmail],
        subject: "Reset your PackRocket password",
        text: `Hi there,\n\nWe received a request to reset your PackRocket password.\n\nClick the link below to set a new password:\n${resetLink}\n\nThis link expires in 1 hour.\n\n– The PackRocket Team`,
        html: `<p>Hi there,</p><p>We received a request to reset your PackRocket password.</p><p><a href="${resetLink}" style="display:inline-block;padding:12px 24px;background:#0084FF;color:#fff;border-radius:8px;text-decoration:none;font-weight:700;">Reset My Password</a></p><p>This link expires in 1 hour.</p><p>– The PackRocket Team</p>`,
      })
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/forgot-password error:", err)
    return res.json({ ok: true })
  }
})

/* -------------------- Update password -------------------- */

app.post("/api/update-password", async (req, res) => {
  try {
    const { email, currentPassword, newPassword } = req.body || {}

    if (!email || !newPassword || !currentPassword) {
      return res.status(400).json({ ok: false, error: "Enter your current password and a new one." })
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ ok: false, error: "New password must be at least 8 characters" })
    }

    const normalizedEmail = normalizeEmail(email)

    if (currentPassword) {
      const { error: signInErr } = await getSupabaseAuth().auth.signInWithPassword({
        email: normalizedEmail,
        password: currentPassword,
      })
      if (signInErr) {
        return res.status(400).json({ ok: false, error: "Current password is incorrect" })
      }
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", normalizedEmail)
      .maybeSingle()

    if (!profile?.id) {
      return res.status(404).json({ ok: false, error: "User not found" })
    }

    const { error: updateErr } = await supabase.auth.admin.updateUserById(profile.id, { password: newPassword })

    if (updateErr) {
      return res.status(500).json({ ok: false, error: "Failed to update password" })
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/update-password error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Reset password via token -------------------- */

app.post("/api/reset-password", async (req, res) => {
  try {
    const { token, newPassword } = req.body || {}

    if (!token || !newPassword) {
      return res.status(400).json({ ok: false, error: "Missing token or new password" })
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ ok: false, error: "Password must be at least 8 characters" })
    }

    const { data: sessionData, error: sessionErr } = await supabase.auth.exchangeCodeForSession(token)

    if (sessionErr || !sessionData?.user) {
      return res.status(400).json({ ok: false, error: "Invalid or expired reset link. Please request a new one." })
    }

    const { error: updateErr } = await supabase.auth.admin.updateUserById(sessionData.user.id, { password: newPassword })

    if (updateErr) {
      return res.status(500).json({ ok: false, error: "Failed to set new password" })
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/reset-password error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ---------------------------- Upload logo ---------------------------- */

app.post("/api/upload-logo", upload.single("file"), realImage, matchSignedInEmail, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email)
    const file = req.file

    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    if (!file) return res.status(400).json({ ok: false, error: "Missing file" })

    const originalName = file.originalname || "logo.png"
    const ext = originalName.includes(".") ? originalName.split(".").pop() : "png"
    const safeEmail = fileFolder(email)
    const filePath = `${safeEmail}/${Date.now()}-logo.${ext}`

    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/png",
        upsert: false,
      })

    if (uploadError) {
      return res.status(500).json({ ok: false, error: "Failed to upload logo" })
    }

    const { data: { publicUrl } } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath)

    if (!publicUrl) {
      return res.status(500).json({ ok: false, error: "Could not get public logo URL" })
    }

    await supabase.from("profiles").update({ logo_url: publicUrl, updated_at: new Date().toISOString() }).eq("email", email)
    await supabase.from("movers").update({ logo_url: publicUrl }).ilike("email", likeExact(email))
    return res.json({ ok: true, url: publicUrl })
  } catch (err) {
    console.error("/api/upload-logo error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Upload hero photo ── */

app.post("/api/upload-hero", upload.single("file"), realImage, matchSignedInEmail, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email)
    const file = req.file

    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    if (!file) return res.status(400).json({ ok: false, error: "Missing file" })

    const ext = (file.originalname || "hero.jpg").split(".").pop()
    const safeEmail = fileFolder(email)
    const filePath = `${safeEmail}/${Date.now()}-hero.${ext}`

    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/jpeg",
        upsert: false,
      })

    if (uploadError) {
      return res.status(500).json({ ok: false, error: "Failed to upload hero photo" })
    }

    const { data: { publicUrl } } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath)

    if (!publicUrl) {
      return res.status(500).json({ ok: false, error: "Could not get public URL" })
    }

    await supabase.from("movers").update({ hero_photo_url: publicUrl }).ilike("email", likeExact(email))

    return res.json({ ok: true, url: publicUrl })
  } catch (err) {
    console.error("/api/upload-hero error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Upload a move-request photo (customer-facing booking form) ────────────
   Called once per photo the customer attaches to a move request, BEFORE
   the request itself is submitted — there's no lead row yet at that
   point, so this just uploads the file to storage and hands back a
   public URL. The booking form collects these URLs client-side and
   sends the finished array as `photoUrls` in the POST /api/leads body,
   which is what actually attaches them to the lead (see photo_urls
   handling there) and includes thumbnails in the mover's notification
   email.

   Requires a `photo_urls` text column on the `leads` table:
     alter table leads add column if not exists photo_urls text;
     alter table leads add column if not exists preferred_time text;
   (Stored as a JSON string, same pattern as movers.gallery_urls.) ── */
app.post("/api/upload-request-photo", upload.single("file"), realImage, async (req, res) => {
  try {
    const file = req.file
    if (!file) return res.status(400).json({ ok: false, error: "Missing file" })
    if (file.size > 15 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: "Photo too large. Max 15MB." })
    }

    const ext = (file.originalname || "photo.jpg").split(".").pop()
    const rand = Math.random().toString(36).slice(2, 8)
    const filePath = `request-photos/${Date.now()}-${rand}.${ext}`

    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/jpeg",
        upsert: false,
      })

    if (uploadError) {
      console.error("upload-request-photo error:", uploadError)
      return res.status(500).json({ ok: false, error: "Failed to upload photo" })
    }

    const { data: { publicUrl } } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath)
    if (!publicUrl) {
      return res.status(500).json({ ok: false, error: "Could not get public URL" })
    }

    return res.json({ ok: true, url: publicUrl })
  } catch (err) {
    console.error("/api/upload-request-photo error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Upload gallery photo (up to 5 per mover) ──────────────────────────────
   Replaces the old "email support to add gallery photos" flow. Uploads the
   image straight to Supabase storage (same bucket as logo/hero) and appends
   the resulting URL to movers.gallery_urls, a JSON array of up to 5 URLs.

   Requires a `gallery_urls` text column on the `movers` table:
     alter table movers add column if not exists gallery_urls text;
   (Stored as a JSON string, same pattern used for business_hours above —
   works with a plain text column, no jsonb migration required.) ── */
app.post("/api/upload-gallery-photo", upload.single("file"), realImage, matchSignedInEmail, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email)
    const file = req.file

    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    if (!file) return res.status(400).json({ ok: false, error: "Missing file" })

    const { data: existing, error: fetchErr } = await supabase
      .from("movers")
      .select("gallery_urls")
      .ilike("email", likeExact(email))
      .maybeSingle()

    if (fetchErr) {
      return res.status(500).json({ ok: false, error: "Failed to load listing" })
    }
    if (!existing) {
      return res.status(404).json({ ok: false, error: "Mover listing not found" })
    }

    const currentUrls = parseGalleryUrls(existing)

    if (currentUrls.length >= 5) {
      return res.status(400).json({
        ok: false,
        error: "You can only have up to 5 gallery photos. Delete one first.",
      })
    }

    const ext = (file.originalname || "gallery.jpg").split(".").pop()
    const safeEmail = fileFolder(email)
    const filePath = `${safeEmail}/${Date.now()}-gallery.${ext}`

    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/jpeg",
        upsert: false,
      })

    if (uploadError) {
      return res.status(500).json({ ok: false, error: "Failed to upload photo" })
    }

    const { data: { publicUrl } } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath)
    if (!publicUrl) {
      return res.status(500).json({ ok: false, error: "Could not get public URL" })
    }

    const updatedUrls = [...currentUrls, publicUrl]

    const { error: updateError } = await supabase
      .from("movers")
      .update({ gallery_urls: JSON.stringify(updatedUrls) })
      .ilike("email", likeExact(email))

    if (updateError) {
      console.error("upload-gallery-photo update error:", updateError)
      return res.status(500).json({ ok: false, error: "Photo uploaded but failed to save to listing" })
    }
    return res.json({ ok: true, url: publicUrl, gallery: updatedUrls })
  } catch (err) {
    console.error("/api/upload-gallery-photo error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Delete a gallery photo ──
   Removes a URL from movers.gallery_urls and best-effort deletes the
   underlying file from storage. Returns the updated gallery array so the
   dashboard can update in place without a full reload. ── */
app.post("/api/delete-gallery-photo", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email)
    const { url } = req.body || {}
    if (!email || !url) {
      return res.status(400).json({ ok: false, error: "Missing email or url" })
    }

    const { data: existing, error: fetchErr } = await supabase
      .from("movers")
      .select("gallery_urls")
      .ilike("email", likeExact(email))
      .maybeSingle()

    if (fetchErr) {
      return res.status(500).json({ ok: false, error: "Failed to load listing" })
    }
    if (!existing) {
      return res.status(404).json({ ok: false, error: "Mover listing not found" })
    }

    const currentUrls = parseGalleryUrls(existing)
    const updatedUrls = currentUrls.filter((u) => u !== url)

    const { error: updateError } = await supabase
      .from("movers")
      .update({ gallery_urls: JSON.stringify(updatedUrls) })
      .ilike("email", likeExact(email))

    if (updateError) {
      console.error("delete-gallery-photo update error:", updateError)
      return res.status(500).json({ ok: false, error: "Failed to delete photo" })
    }

    // Best-effort: also remove the underlying file from storage. Never
    // fails the request if this doesn't work — the DB is the source of
    // truth for what the dashboard/listing show.
    try {
      const marker = `/${LOGO_BUCKET}/`
      const idx = url.indexOf(marker)
      if (idx !== -1) {
        const storagePath = url.slice(idx + marker.length)
        await supabase.storage.from(LOGO_BUCKET).remove([storagePath])
      }
    } catch (removeErr) {
      console.warn("Gallery storage file removal failed (non-fatal):", removeErr?.message)
    }
    return res.json({ ok: true, gallery: updatedUrls })
  } catch (err) {
    console.error("/api/delete-gallery-photo error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Nearby movers by radius ── */

app.get("/api/movers/nearby", async (req, res) => {
  try {
    const radiusMiles = Math.min(500, Math.max(1, parseFloat(req.query.radius) || 50))
    const zipParam = String(req.query.zip || "").trim()
    const latParam = parseFloat(req.query.lat)
    const lngParam = parseFloat(req.query.lng)

    let centerLat = null
    let centerLng = null

    if (isFinite(latParam) && isFinite(lngParam)) {
      centerLat = latParam
      centerLng = lngParam
    } else if (zipParam) {
      try {
        const geoRes = await fetch(
          `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(zipParam)}&country=us&format=json&limit=1`,
          { headers: { "User-Agent": "PackRocket/1.0", "Accept-Language": "en" } }
        )
        const geoData = await geoRes.json()
        if (geoData?.[0]) {
          centerLat = parseFloat(geoData[0].lat)
          centerLng = parseFloat(geoData[0].lon)
        }
      } catch (geoErr) {
        console.error("Geocode error:", geoErr?.message)
      }
    }

    if (!isFinite(centerLat) || !isFinite(centerLng)) {
      return res.status(400).json({ ok: false, error: "Could not resolve location." })
    }

    let moversQuery = supabase.from("movers").select("*").limit(500)
    if (listedOnly) moversQuery = moversQuery.eq("listed", true)
    const { data: allMovers, error } = await moversQuery

    if (error) return res.status(500).json({ ok: false, error: "Failed to fetch movers" })

    const nearby = []
    for (const mover of allMovers) {
      const lat = mover.lat
      const lng = mover.lng
      if (!isFinite(lat) || !isFinite(lng)) continue
      const dist = haversineMiles(centerLat, centerLng, lat, lng)
      if (dist <= radiusMiles) {
        nearby.push({ mover, distanceMiles: Math.round(dist * 10) / 10 })
      }
    }

    nearby.sort((a, b) => a.distanceMiles - b.distanceMiles)

    return res.json({
      ok: true,
      centerLat,
      centerLng,
      radiusMiles,
      records: nearby.map(({ mover, distanceMiles }) =>
        mapMoverToAirtableShape({ ...mover, _distanceMiles: distanceMiles })
      ),
    })
  } catch (err) {
    console.error("/api/movers/nearby error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Movers search ── */

app.get("/api/movers", async (req, res) => {
  try {
    const cityRaw  = String(req.query.city  || "").trim()
    const stateRaw = String(req.query.state || "").trim()
    const queryRaw = String(req.query.query || "").trim()

    const qRaw = queryRaw || [cityRaw, stateRaw].filter(Boolean).join(" ").trim()
    // The app sends listed=1 so it only shows movers PackRocket has approved.
    // With all=1 and no place, it gets every listed mover (the app's first look).
    const listedOnly = req.query.listed === "1"
    const within = Math.min(250, Math.max(0, Number(req.query.within) || 0))
    if (!qRaw && req.query.all === "1") {
      let q = supabase.from("movers").select("*").limit(200)
      if (listedOnly) q = q.eq("listed", true)
      const { data, error } = await q.order("created_at", { ascending: true })
      if (error) return res.status(500).json({ error: "Failed to fetch movers" })
      return res.json({ records: (data || []).map((m) => mapMoverToAirtableShape(m)) })
    }
    if (!qRaw) return res.json({ records: [] })

    let customerLat = null
    let customerLng = null
    const customerCity = (cityRaw || queryRaw).toLowerCase().trim()
    // A ZIP or "City, ST" is found in the bundled US list first: instant and always available.
    const zipHit = /^\d{5}$/.test(queryRaw) ? require("zipcodes").lookup(queryRaw) : null
    const cityHit = !zipHit && /^[^,]+,\s*[A-Za-z]{2}$/.test(queryRaw) ? findCity(queryRaw.split(",")[0], queryRaw.split(",")[1]) : null
    if (zipHit) { customerLat = zipHit.latitude; customerLng = zipHit.longitude }
    else if (cityHit) { customerLat = cityHit.lat; customerLng = cityHit.lng }
    if (customerLat === null) try {
      const coords = await geocodeMoverAddress({
        city:  cityRaw  || queryRaw,
        state: stateRaw || "",
        zip:   "",
      })
      customerLat = coords.lat
      customerLng = coords.lng
    } catch (geoErr) {
      console.warn("Customer geocode failed, falling back to text search:", geoErr.message)
      console.warn("Query was:", cityRaw, stateRaw, queryRaw)
    }

    // Same rule as the all=1 list: the app only sees movers PackRocket has approved.
    let moversQ = supabase.from("movers").select("*").limit(500)
    if (listedOnly) moversQ = moversQ.eq("listed", true)
    const { data: allMovers, error } = await moversQ

    if (error) return res.status(500).json({ error: "Failed to fetch movers" })

    if (customerLat !== null && customerLng !== null) {
      const scored = []

      for (const mover of allMovers) {
        const moverLat    = mover.lat
        const moverLng    = mover.lng
        const moverRadius = mover.service_radius_miles ?? 50

        if (!isFinite(moverLat) || !isFinite(moverLng)) {
          const textMatch =
            (mover.city  || "").toLowerCase().includes(customerCity) ||
            (mover.state || "").toLowerCase().includes(stateRaw.toLowerCase()) ||
            (mover.zip   || "").includes(queryRaw)
          if (textMatch) scored.push({ mover, dist: Infinity, exactCity: false })
          continue
        }

        const dist = haversineMiles(customerLat, customerLng, moverLat, moverLng)
        // Covered if the customer is near a town the mover lists, or inside the mover's radius.
        // "within" lets a customer look farther; those movers are marked as farther out.
        const towns = Array.isArray(mover.service_area_cache?.points) ? mover.service_area_cache.points : []
        const nearTown = towns.some((t) => isFinite(t.lat) && haversineMiles(customerLat, customerLng, t.lat, t.lng) <= 12)
        const coverage = nearTown ? "area" : dist <= moverRadius ? "radius" : dist <= within ? "farther" : null
        if (!coverage) continue
        const exactCity = (mover.city || "").toLowerCase().trim() === customerCity.split(",")[0].trim()
        scored.push({ mover, dist, exactCity, coverage })
      }

      const far = (x) => (x.coverage === "farther" ? 1 : 0)
      scored.sort((a, b) => {
        if (far(a) !== far(b)) return far(a) - far(b)
        if (a.exactCity !== b.exactCity) return a.exactCity ? -1 : 1
        return a.dist - b.dist
      })
      const records = scored.map(({ mover, dist, coverage }) =>
        mapMoverToAirtableShape({
          ...mover,
          _coverage: coverage || "",
          _distanceMiles: isFinite(dist) ? Math.round(dist * 10) / 10 : null,
        })
      )

      return res.json({ records })
    }

// Fallback text search
    const qClean = qRaw.toLowerCase().trim().replace(/,/g, "")
    const qParts = qClean.split(/\s+/).filter(Boolean) // e.g. ["foley", "al"]

    const filtered = allMovers.filter((m) => {
      const mCity  = (m.city  || "").toLowerCase()
      const mState = (m.state || "").toLowerCase()
      const mName  = (m.name  || "").toLowerCase()
      const mZip   = (m.zip   || "")

      return (
        (mCity  && qClean.includes(mCity)) ||
        (mState && qParts.includes(mState)) ||
        mName.includes(qClean) ||
        (mZip && qClean.includes(mZip))
      )
    })

    return res.json({
      records: filtered.map((m) => mapMoverToAirtableShape(m)),
    })
  } catch (err) {
    console.error("/api/movers error:", err)
    return res.status(500).json({ error: "Server error" })
  }
})

/* ── Get mover by email ── */

app.get("/api/movers/by-email", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: mover, error } = await supabase
      .from("movers")
      .select("*")
      .ilike("email", likeExact(email))
      .maybeSingle()

    if (error || !mover) return res.status(404).json({ ok: false, error: "Not found" })

    return res.json({ ok: true, record: mapMoverToAirtableShape(mover, true) })
  } catch (err) {
    console.error("/api/movers/by-email error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Check mover availability ── */

app.get("/api/movers/:id/availability", async (req, res) => {
  try {
    const { id } = req.params
    if (!id) return res.status(400).json({ ok: false, error: "Missing id" })

    // Check profiles first, then movers table
    let supabaseMoverId = null
    let moverPlan = "Free"

    const { data: profile } = await supabase
      .from("profiles")
      .select("id, plan")
      .eq("id", id)
      .maybeSingle()

    if (profile) {
      supabaseMoverId = profile.id
      moverPlan = profile.plan || "Free"
    } else {
      const { data: moverRow } = await supabase
        .from("movers")
        .select("email, plan")
        .eq("id", id)
        .maybeSingle()

      if (moverRow?.email) {
        const { data: profileByEmail } = await supabase
          .from("profiles")
          .select("id, plan")
          .ilike("email", likeExact(moverRow.email))
          .maybeSingle()
        if (profileByEmail) {
          supabaseMoverId = profileByEmail.id
          moverPlan = profileByEmail.plan || "Free"
        }
      }
    }

    // Movers join free with no monthly request limit, so every mover is available.
    return res.json({ ok: true, available: true, plan: moverPlan })
  } catch (err) {
    console.error("/api/movers/:id/availability error:", err)
    return res.json({ ok: true, available: true })
  }
})

/* ── Single mover by ID ── */

app.get("/api/movers/:id", async (req, res) => {
  try {
    const { id } = req.params
    if (!id) return res.status(400).json({ error: "Missing id" })

    const { data: mover, error } = await supabase
      .from("movers")
      .select("*")
      .eq("id", id)
      .maybeSingle()

    if (error || !mover) return res.status(404).json({ error: "Mover not found" })

    return res.json({ record: mapMoverToAirtableShape(mover) })
  } catch (err) {
    console.error("movers/:id error:", err)
    return res.status(404).json({ error: "Mover not found" })
  }
})

/* ── Update listing fields from dashboard ── */

app.post("/api/update-listing", async (req, res) => {
  try {
   const {
     email,
     description,
     features,
     service_areas,
     services,
     response_time,
     website,
     business_hours,
     verified_subtitle,
     crew_type,
     pricing_type,
     hourly_rate,
     starting_price,
     crew_size,
     insurance_status,
     truck_color,
     truck_font,
     truck_line1,
     truck_line2,
     truck_look,
     business_name,
   } = req.body || {}

    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const updates = {}
    if (description !== undefined) updates.description = String(description || "").slice(0, 2000)
    if (features !== undefined) updates.features = Array.isArray(features) ? features.join(",") : features
    if (service_areas !== undefined && service_areas !== "") updates.service_areas = service_areas
    if (services !== undefined) updates.services = Array.isArray(services) ? services.join(",") : services
    if (response_time !== undefined && response_time !== "") updates.response_time = response_time
if (business_hours !== undefined && business_hours !== "") updates.business_hours = business_hours

    // "PackRocket Verified" subtitle line — e.g. "Reliable movers • Customer favorite".
    // Movers can customize this; empty string clears it back to the default.
    if (verified_subtitle !== undefined) {
      updates.verified_subtitle = String(verified_subtitle).slice(0, 80)
    }

    // Crew/truck box toggle: "truck" (Crew Included / Truck & equipment provided)
    // or "labor_only" (Labor Only / Bring your own truck).
    if (crew_type !== undefined) {
      updates.crew_type = crew_type === "labor_only" ? "labor_only" : "truck"
    }

    if (pricing_type !== undefined) {
      if (!["hourly", "start", "quote", "custom"].includes(pricing_type)) return res.status(400).json({ ok: false, error: "Pick how you price: hourly, starting price, free quote or custom quote." })
      updates.pricing_type = pricing_type
    }
    const money = (v) => (v === null || v === "" ? null : Number(v))
    if (hourly_rate !== undefined) {
      const n = money(hourly_rate)
      if (n !== null && !(n > 0 && n < 10000)) return res.status(400).json({ ok: false, error: "Hourly rate looks wrong" })
      updates.hourly_rate = n
    }
    if (starting_price !== undefined) {
      const n = money(starting_price)
      if (n !== null && !(n > 0 && n < 100000)) return res.status(400).json({ ok: false, error: "Starting price looks wrong" })
      updates.starting_price = n
    }
    if (crew_size !== undefined) {
      const n = crew_size === null || crew_size === "" ? null : parseInt(crew_size, 10)
      if (n !== null && !(n >= 1 && n <= 20)) return res.status(400).json({ ok: false, error: "Crew size looks wrong" })
      updates.crew_size = n
    }
    if (truck_color !== undefined) {
      if (truck_color && !/^#[0-9a-fA-F]{6}$/.test(truck_color)) return res.status(400).json({ ok: false, error: "truck_color must look like #F2B632" })
      updates.truck_color = truck_color || null
    }
    // Lettering on the mover's truck: one of the app's styles, and up to two short lines.
    if (truck_font !== undefined) {
      if (truck_font && !["bold", "slab", "script", "tall", "retro", "logo", "crew"].includes(truck_font)) return res.status(400).json({ ok: false, error: "truck_font must be bold, slab, script, tall, retro, logo or crew" })
      updates.truck_font = truck_font || null
    }
    for (const [key, val] of [["truck_line1", truck_line1], ["truck_line2", truck_line2]]) {
      if (val === undefined) continue
      const clean = String(val || "").replace(/[\u0000-\u001f]/g, "").trim()
      if (clean.length > 14) return res.status(400).json({ ok: false, error: "Each line on the truck can be up to 14 characters." })
      updates[key] = clean || null
    }
    // What shows on the card (truck with lettering, truck with logo, or crew photo). Kept apart from
    // the lettering style, so switching looks never loses the style a mover picked.
    if (truck_look !== undefined) {
      if (!["letters", "logo", "crew"].includes(truck_look)) return res.status(400).json({ ok: false, error: "Pick lettering, logo or crew photo." })
      updates.truck_look = truck_look
    }
    let newName = null
    if (business_name !== undefined) {
      newName = String(business_name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80)
      if (newName.length < 2) return res.status(400).json({ ok: false, error: "Enter your business name." })
      updates.name = newName
    }
    let insuranceNowInsured = false
    if (insurance_status !== undefined) {
      const v = insurance_status || null
      if (v && !["insured", "on_request", "none"].includes(v)) return res.status(400).json({ ok: false, error: "insurance_status must be insured, on_request or none" })
      const { data: before } = await supabase.from("movers").select("insurance_status").ilike("email", likeExact(normalizeEmail(email))).maybeSingle()
      insuranceNowInsured = v === "insured" && before?.insurance_status !== "insured"
      updates.insurance_status = v
      updates.insurance_updated_at = new Date().toISOString()
    }

    const { error } = await supabase
      .from("movers")
      .update(updates)
      .ilike("email", likeExact(normalizeEmail(email)))

    if (error) {
      console.error("update-listing error:", error?.message)
      return res.status(500).json({ ok: false, error: "Couldn't save your profile. Please try again." })
    }
    if (newName) await supabase.from("profiles").update({ business_name: newName }).ilike("email", likeExact(normalizeEmail(email)))

    // A mover just said they're insured. PackRocket doesn't verify this,
    // but the team gets a heads-up so they can take a look.
    if (insuranceNowInsured) {
      try {
        await resend.emails.send({
          from: "PackRocket <noreply@packrocket.co>",
          to: [process.env.ADMIN_EMAIL || "support@packrocket.co"],
          subject: `Mover says they're insured: ${email}`,
          text: `${email} just marked their listing as insured on PackRocket.\n\nPackRocket does not verify insurance. Take a look if you want to follow up.`,
        })
      } catch (e) {
        console.error("Insurance notice email failed (non-fatal):", e?.message)
      }
    }
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/update-listing error:", err?.message || err)
    return res.status(500).json({ ok: false, error: err?.message || "Server error" })
  }
})

/* ── Mover Dashboard ── */

app.get("/api/mover-dashboard", async (req, res) => {
  try {
    const rawEmail = req.query.email
    if (!rawEmail) return res.status(400).json({ ok: false, error: "Missing email" })

    const email = normalizeEmail(rawEmail)

    const { data: profile, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("email", email)
      .maybeSingle()

    if (error) return res.status(500).json({ ok: false, error: "Profile lookup failed" })
    if (!profile) return res.status(404).json({ ok: false, error: "Profile not found" })

    const mover = mapProfileToMover(profile)
    const subscriptionTier = profile.plan || "Free"
    const nextPaymentDate = formatDateLabel(profile.current_period_end)

    return res.json({ ok: true, mover, subscriptionTier, nextPaymentDate })
  } catch (err) {
    console.error("mover-dashboard route error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Update profile ── */

app.post("/api/update-profile", async (req, res) => {
  try {
    const {
      email,
      full_name,
      business_name,
      phone_e164,
      city,
      state,
      zip,
      logo_url,
      starting_price,
      service_radius_miles,
    } = req.body

    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const normalizedEmail = normalizeEmail(email)

    const updates = {
      full_name,
      business_name,
      phone_e164,
      city,
      state,
      zip,
      logo_url,
      starting_price,
      service_radius_miles,
      updated_at: new Date().toISOString(),
    }

    Object.keys(updates).forEach((k) => {
      if (updates[k] === undefined) delete updates[k]
    })

    const { data, error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("email", normalizedEmail)
      .select("*")
      .single()

    if (error || !data) {
      return res.status(500).json({ ok: false, error: "Failed to update profile" })
    }

    // Sync to movers table instead of Airtable
    setImmediate(() => {
      upsertSupabaseMoverFromProfile(data).catch((e) =>
        console.error("Movers sync failed:", e)
      )
    })

    const mover = mapProfileToMover(data)
    return res.json({ ok: true, mover, profileCompletion: mover.profileCompletion })
  } catch (err) {
    console.error("update-profile route error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Signup ── */

app.post("/api/signup", requireSignupCode, async (req, res) => {
  try {
    const {
      fullName,
      businessName,
      email,
      phoneE164,
      zipCode,
      password,
      smsOptIn,
      plan = "Free",
    } = req.body

    if (!email || !password) {
      return res.status(400).json({ ok: false, code: "MISSING_FIELDS", error: "Please enter an email and password." })
    }

    const normalizedEmail = normalizeEmail(email)

    const { data: existingProfile } = await supabase
      .from("profiles")
      .select("id, email")
      .eq("email", normalizedEmail)
      .maybeSingle()

    if (existingProfile) {
      return res.status(400).json({ ok: false, code: "EMAIL_IN_USE", error: "An account with this email already exists. Please log in instead." })
    }

    const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
    })

    if (authErr || !authUser?.user) {
      const msg = String(authErr?.message || "").toLowerCase()
      const alreadyExists = msg.includes("already") || msg.includes("exists") || msg.includes("registered") || msg.includes("duplicate")
      return res.status(400).json({
        ok: false,
        code: alreadyExists ? "EMAIL_IN_USE" : "SIGNUP_FAILED",
        error: alreadyExists
          ? "This email already has a PackRocket account. Try logging in or using Forgot password."
          : "We couldn't create your account. Please try again.",
      })
    }

    const user = authUser.user

    const { error: upsertErr } = await supabase.from("profiles").upsert(
      {
        id: user.id,
        email: normalizedEmail,
        full_name: fullName || "",
        business_name: businessName || "",
        phone_e164: phoneE164 || "",
        zip: zipCode || "",
        sms_opt_in: !!smsOptIn,
        plan,
        status: "pending",
        approval_status: "pending",
      },
      { onConflict: "id" }
    )

    if (upsertErr) {
      try { await supabase.auth.admin.deleteUser(user.id) } catch {}
      return res.status(400).json({ ok: false, code: "PROFILE_UPSERT_FAILED", error: "We couldn't finish setting up your account. Please try again." })
    }

    const baseUrl = process.env.PUBLIC_URL || "https://packrocket.co"

    // Welcome email — sent regardless of plan (Free or paid), since the
    // account exists either way; billing/checkout happens after this.
    try {
      await resend.emails.send({
        from: "PackRocket <noreply@packrocket.co>",
        to: [normalizedEmail],
        subject: "Welcome to PackRocket! 🚛",
        text:
          `Hi ${fullName || businessName || "there"},\n\n` +
          `Thanks for signing up with PackRocket as a mover! Your account is ready.\n\n` +
          `Log in any time to complete your profile, set your service area, and start getting move requests from customers near you:\n` +
          `${baseUrl}/dashboard?email=${encodeURIComponent(normalizedEmail)}\n\n` +
          `Welcome aboard!\n– The PackRocket Team`,
      })
    } catch (welcomeErr) {
      console.error("Mover welcome email failed (non-fatal):", welcomeErr?.message)
    }

    if (plan === "Free") {
      await supabase.from("profiles").update({ status: "active" }).eq("id", user.id)

      const { data: savedProfile } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .maybeSingle()

      if (savedProfile) {
        await upsertSupabaseMoverFromProfile(savedProfile).catch((e) =>
          console.error("Movers sync on Free signup failed:", e)
        )
        notifyMoverReview({ email: normalizedEmail, businessName, phoneE164, zipCode })
      }

      return res.json({ ok: true, url: `${baseUrl}/dashboard?email=${encodeURIComponent(normalizedEmail)}` })
    }

    let stripeCustomerId = null
    const { data: profileRow } = await supabase.from("profiles").select("stripe_customer_id").eq("id", user.id).maybeSingle()

    if (profileRow?.stripe_customer_id) {
      stripeCustomerId = profileRow.stripe_customer_id
    } else {
      const customer = await stripe.customers.create({
        email: normalizedEmail,
        name: fullName || businessName || normalizedEmail,
        metadata: { user_id: user.id, plan },
      })
      stripeCustomerId = customer.id
      await supabase.from("profiles").update({ stripe_customer_id: customer.id }).eq("id", user.id)
    }

    // Sync to movers table before answering, so the app can open the new mover's profile right away.
    await (async () => {
      await upsertSupabaseMoverFromProfile({
        id: user.id,
        email: normalizedEmail,
        full_name: fullName || "",
        business_name: businessName || "",
        phone_e164: phoneE164 || "",
        zip: zipCode || "",
        city: "",
        state: "",
        logo_url: "",
        plan,
      }).catch((e) => console.error("Movers sync on paid signup failed:", e))
    })()

    const planPath = plan === "Pro" ? "/pro" : plan === "Enterprise" ? "/enterprise" : "/starter"
    const priceId = PRICE_IDS[plan]

    if (!priceId) {
      return res.status(500).json({ ok: false, code: "STRIPE_PRICE_MISSING", error: `Stripe price ID not configured for plan: ${plan}.` })
    }

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: stripeCustomerId,
      line_items: [{ price: priceId, quantity: 1 }],
      allow_promotion_codes: true,
      success_url: `${baseUrl}/dashboard?session_id={CHECKOUT_SESSION_ID}&email=${encodeURIComponent(normalizedEmail)}`,
      cancel_url: `${baseUrl}${planPath}?canceled=1`,
    })

    if (!session?.url) {
      return res.status(500).json({ ok: false, code: "STRIPE_URL_MISSING", error: "We couldn't start checkout. Please try again." })
    }

    return res.json({ ok: true, url: session.url })
  } catch (err) {
    console.error("Signup error:", err)
    return res.status(500).json({ ok: false, code: "SIGNUP_FAILED", error: `Signup failed: ${err?.message || String(err)}` })
  }
})

/* ── Login ── */

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body
    if (!email || !password) return res.status(400).json({ ok: false, error: "Missing fields" })

    const normalizedEmail = normalizeEmail(email)
    const { data, error } = await getSupabaseAuth().auth.signInWithPassword({ email: normalizedEmail, password })

    if (error || !data?.user) {
      const msg = String(error?.message || "").toLowerCase()
      const badCreds = msg.includes("invalid") || msg.includes("credentials") || msg.includes("password") || msg.includes("not found")
      return res.status(400).json({
        ok: false,
        error: badCreds ? "Incorrect email or password. Please try again." : "Login failed. Please try again.",
      })
    }

    return res.json({ ok: true, email: normalizedEmail, userId: data.user.id, accessToken: data.session?.access_token || "", refreshToken: data.session?.refresh_token || "" })
  } catch (err) {
    console.error("Login route error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Stripe Billing Portal ── */

app.get("/api/stripe/manage-billing", async (req, res) => {
  try {
    const rawEmail = req.query.email
    if (!rawEmail) return res.status(400).json({ ok: false, error: "Missing email" })

    const email = normalizeEmail(rawEmail)
    const baseUrl = process.env.PUBLIC_URL || "https://packrocket.co"

    const { data: profile, error } = await supabase
      .from("profiles")
      .select("id, stripe_customer_id, plan")
      .ilike("email", likeExact(email))
      .single()

    if (error || !profile) return res.status(404).json({ ok: false, error: "Profile not found" })

    if (!profile.stripe_customer_id || profile.plan === "Free") {
      const priceId = PRICE_IDS.Pro
      if (!priceId) return res.status(500).json({ ok: false, error: "Pro price not configured" })

      let stripeCustomerId = profile.stripe_customer_id
      if (!stripeCustomerId) {
        const customer = await stripe.customers.create({ email, metadata: { user_id: profile.id } })
        stripeCustomerId = customer.id
        await supabase.from("profiles").update({ stripe_customer_id: customer.id }).eq("id", profile.id)
      }

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: stripeCustomerId,
        line_items: [{ price: priceId, quantity: 1 }],
        allow_promotion_codes: true,
        success_url: `${baseUrl}/dashboard?session_id={CHECKOUT_SESSION_ID}&email=${encodeURIComponent(email)}`,
        cancel_url: `${baseUrl}/dashboard?email=${encodeURIComponent(email)}`,
      })

      return res.redirect(303, session.url)
    }

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: profile.stripe_customer_id,
      return_url: `${baseUrl}/dashboard?email=${encodeURIComponent(email)}`,
    })

    return res.redirect(303, portalSession.url)
  } catch (err) {
    console.error("manage-billing route error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Cancel subscription ── */

app.post("/api/stripe/cancel-subscription", async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: profile } = await supabase
      .from("profiles")
      .select("id, stripe_subscription_id, stripe_customer_id")
      .ilike("email", likeExact(normalizeEmail(email)))
      .single()

    if (!profile?.stripe_subscription_id) {
      return res.status(400).json({ ok: false, error: "No active subscription found" })
    }

    const updatedSub = await stripe.subscriptions.update(profile.stripe_subscription_id, { cancel_at_period_end: true })

    await supabase.from("profiles").update({
      status: "cancelling",
      stripe_subscription_id: updatedSub.id,
      current_period_end: new Date(updatedSub.current_period_end * 1000).toISOString(),
    }).eq("id", profile.id)

    return res.json({ ok: true, subscriptionId: updatedSub.id, current_period_end: new Date(updatedSub.current_period_end * 1000).toISOString() })
  } catch (err) {
    console.error("cancel-subscription error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Route proxy ── */

app.get("/api/route", async (req, res) => {
  try {
    const { fromLat, fromLng, toLat, toLng } = req.query
    if (!fromLat || !fromLng || !toLat || !toLng) {
      return res.status(400).json({ error: "Missing coordinates" })
    }

    const url = `https://router.project-osrm.org/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=false`
    const response = await fetch(url, { headers: { "User-Agent": "PackRocket/1.0" } })

    if (!response.ok) throw new Error(`OSRM error: ${response.status}`)

    const data = await response.json()
    if (data.code !== "Ok" || !data.routes?.[0]?.geometry?.coordinates?.length) {
      throw new Error("No route returned")
    }

    const coordinates = data.routes[0].geometry.coordinates.map((c) => [c[1], c[0]])
    return res.json({ coordinates })
  } catch (err) {
    console.error("/api/route error:", err?.message)
    return res.status(500).json({ error: "Routing failed" })
  }
})

/* ── Update account email ── */

app.post("/api/update-email", async (req, res) => {
  return res.status(410).json({ ok: false, code: "USE_SUPPORT", error: "To change your email, write to support@packrocket.co from your current address." })
  try {
    const { email, newEmail } = req.body || {}
    if (!email || !newEmail) {
      return res.status(400).json({ ok: false, error: "Missing fields" })
    }
    const normalizedNew = normalizeEmail(newEmail)
    const { data: profile } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", normalizeEmail(email))
      .maybeSingle()
    if (!profile?.id) {
      return res.status(404).json({ ok: false, error: "User not found" })
    }
    const { error: authErr } = await supabase.auth.admin.updateUserById(profile.id, { email: normalizedNew })
    if (authErr) {
      return res.status(500).json({ ok: false, error: "Failed to update email" })
    }
    await supabase.from("profiles").update({ email: normalizedNew }).eq("id", profile.id)
    await supabase.from("movers").update({ email: normalizedNew }).ilike("email", likeExact(normalizeEmail(email)))
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/update-email error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
}) 

/* -------------------- Support contact -------------------- */

app.post("/api/support", async (req, res) => {
  try {
    const b = req.body || {}
    // A hidden field people never see; forms filled in by bots fill it. Answer as if sent, send nothing.
    if (String(b.website || "").trim()) return res.json({ ok: true })
    // One line of plain text: no control characters or line breaks (they could forge email headers), capped.
    const line = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
    const name = line(b.name, 80)
    const email = normalizeEmail(line(b.email, 254))
    const topic = ["Customer", "Mover", "Other"].includes(b.topic) ? b.topic : "Other"
    const subject = line(b.subject, 120)
    const message = String(b.message ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, 4000)
    if (!name || !message) return res.status(400).json({ ok: false, error: "Add your name and a message." })
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ ok: false, error: "Enter an email like you@email.com so we can write back." })
    if (message.length < 5) return res.status(400).json({ ok: false, error: "Tell us a little more in your message." })
    // On top of the general limit: at most 5 messages an hour from one address or one email.
    if (over(`support:${req.ip || "?"}`, 5, 60 * MIN) || over(`support:${email}`, 5, 60 * MIN)) {
      return res.status(429).json({ ok: false, code: "SLOW_DOWN", error: "You've sent a few messages already. Please wait a bit, or email support@packrocket.co." })
    }
    const r = await resend.emails.send({
      from: "PackRocket Support <leads@packrocket.co>",
      to: [process.env.SUPPORT_EMAIL || process.env.LEADS_BCC_EMAIL || "support@packrocket.co"],
      replyTo: email,
      subject: `Support (${topic}): ${subject || "New message"} from ${name}`,
      text: `Name: ${name}\nEmail: ${email}\nFrom: ${topic}\nSubject: ${subject || "-"}\n\n${message}\n\nReply to this email to answer ${name}.`,
    })
    if (r?.error) return res.status(502).json({ ok: false, error: "We couldn't send that just now. Email support@packrocket.co." })
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/support error:", err)
    return res.status(500).json({ ok: false })
  }
})

/* ==========================================================================
   CUSTOMER ACCOUNT ROUTES

   These are intentionally SEPARATE from /api/signup, /api/login, and
   /api/update-profile above — those three write to the `profiles` table,
   which is mover-only (business_name, service_radius_miles, plan,
   approval_status...). These use a separate `customers` table instead.
   Run 1_supabase_migration.sql in Supabase before this will work — it
   creates `customers`, `saved_movers`, and adds `customer_id` to `reviews`.

   Auth model note: like the rest of this file (/api/update-profile,
   /api/leads, etc.), these routes identify the customer by email in the
   request body rather than a bearer token, matching the existing security
   model of the app.
   ========================================================================== */

function mapCustomerToPublic(row) {
  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name || "",
    phone: row.phone || "",
    avatarUrl: row.avatar_url || "",
  }
}

/* ── Customer signup ── */
/* ---------- SIGN IN WITH APPLE OR GOOGLE (app) ----------
   The app signs in with Apple or Google through Supabase Auth and sends the
   Supabase access token here. This makes sure the matching customer or mover
   account exists. A new mover gets { needsDetails: true } until the app sends
   business name, phone and ZIP. */
app.post("/api/session/social", async (req, res) => {
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")
    if (!token) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: who, error: whoErr } = await supabase.auth.getUser(token)
    const user = who?.user
    if (whoErr || !user?.email) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })

    const email = normalizeEmail(user.email)
    const role = req.body?.role === "mover" ? "mover" : "customer"
    const meta = user.user_metadata || {}
    const fullName = String(req.body?.fullName || meta.full_name || meta.name || "").trim().slice(0, 120)

    const { data: profile } = await supabase.from("profiles").select("id, email, full_name, business_name").eq("email", email).maybeSingle()
    const { data: customer } = await supabase.from("customers").select("*").eq("email", email).maybeSingle()

    // The app keeps one account for both sides: it signs in, then asks /api/account which sides exist.
    if (req.body?.unified === true) {
      if (!customer && !profile) {
        const { error } = await supabase.from("customers").insert([{ id: user.id, email, full_name: fullName }])
        if (error) return res.status(400).json({ ok: false, code: "PROFILE_UPSERT_FAILED", error: "We couldn't finish setting up your account. Please try again." })
      }
      return res.json({ ok: true, email, name: profile?.business_name || customer?.full_name || profile?.full_name || fullName })
    }

    if (role === "customer") {
      if (customer) return res.json({ ok: true, role, email, name: customer.full_name || fullName })
      if (profile) return res.status(400).json({ ok: false, code: "EMAIL_IS_MOVER", error: "This account is set up as a mover. Use \u201cI'm a mover\u201d to sign in." })
      const { error } = await supabase.from("customers").insert([{ id: user.id, email, full_name: fullName }])
      if (error) return res.status(400).json({ ok: false, code: "PROFILE_UPSERT_FAILED", error: "We couldn't finish setting up your account. Please try again." })
      return res.json({ ok: true, role, email, name: fullName, created: true })
    }

    if (profile) return res.json({ ok: true, role, email, name: profile.business_name || profile.full_name || fullName })
    if (customer) return res.status(400).json({ ok: false, code: "EMAIL_IS_CUSTOMER", error: "This account is set up for moving, not as a mover. Use a different Apple or Google account for your business." })

    const businessName = String(req.body?.businessName || "").trim().slice(0, 120)
    const phoneE164 = String(req.body?.phoneE164 || "").trim()
    const zipCode = String(req.body?.zipCode || "").trim()
    if (!businessName || !/^\+1\d{10}$/.test(phoneE164) || !/^\d{5}$/.test(zipCode)) {
      return res.json({ ok: true, role, email, name: fullName, needsDetails: true })
    }
    const { error: upsertErr } = await supabase.from("profiles").upsert({
      id: user.id, email, full_name: fullName, business_name: businessName, phone_e164: phoneE164, zip: zipCode,
      sms_opt_in: false, plan: "Free", status: "active", approval_status: "pending",
    }, { onConflict: "id" })
    if (upsertErr) return res.status(400).json({ ok: false, code: "PROFILE_UPSERT_FAILED", error: "We couldn't finish setting up your account. Please try again." })
    const { data: saved } = await supabase.from("profiles").select("*").eq("id", user.id).maybeSingle()
    if (saved) await upsertSupabaseMoverFromProfile(saved).catch((e) => console.error("Movers sync on social signup failed:", e))
    notifyMoverReview({ email, businessName, phoneE164, zipCode })
    return res.json({ ok: true, role, email, name: businessName, created: true })
  } catch (err) {
    console.error("/api/session/social error:", err)
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." })
  }
})


/* -------------------- Signup email code --------------------
   Email signups must prove they own the address: we email a 6-digit code and signup needs it.
   The code is an HMAC of the email and a 15-minute window, so nothing is stored; the current and
   previous window both work (15 to 30 minutes). Apple and Google sign-ins are already verified. */
const SIGNUP_CODE_KEY = process.env.SIGNUP_CODE_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || require("crypto").randomBytes(32)
const SIGNUP_WINDOW = 15 * 60 * 1000
function signupCode(email, w) {
  const h = require("crypto").createHmac("sha256", SIGNUP_CODE_KEY).update(`signup:${normalizeEmail(email)}:${w}`).digest()
  return String(h.readUInt32BE(0) % 1000000).padStart(6, "0")
}
function signupCodeOk(email, code) {
  const c = String(code || "").replace(/\D/g, "")
  if (c.length !== 6 || !email) return false
  const w = Math.floor(Date.now() / SIGNUP_WINDOW)
  return [w, w - 1].some((x) => require("crypto").timingSafeEqual(Buffer.from(signupCode(email, x)), Buffer.from(c)))
}
function requireSignupCode(req, res, next) {
  if (process.env.SIGNUP_EMAIL_CODE === "off") return next()
  const email = normalizeEmail(req.body?.email || "")
  if (!signupCodeOk(email, req.body?.emailCode)) {
    return res.status(400).json({ ok: false, code: "EMAIL_CODE", error: req.body?.emailCode ? "That code isn't right or has expired. Check your email or send a new code." : "Enter the 6-digit code we emailed you. If you don't see it, update the app." })
  }
  next()
}
app.post("/api/signup/code", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email || "")
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: "Enter a valid email." })
    const code = signupCode(email, Math.floor(Date.now() / SIGNUP_WINDOW))
    await resend.emails.send({ from: "PackRocket <noreply@packrocket.co>", to: [email], subject: `Your PackRocket code: ${code}`,
      text: `Hi,\n\nYour code to finish creating your PackRocket account is:\n\n${code}\n\nType it in the app. It works for 15 minutes.\n\nIf you didn't ask for this, you can ignore this email.\n\n– PackRocket`,
      html: `<p>Hi,</p><p>Your code to finish creating your PackRocket account is:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p><p>Type it in the app. It works for 15 minutes.</p><p>If you didn't ask for this, you can ignore this email.</p><p>– PackRocket</p>` })
    return res.json({ ok: true })
  } catch (err) { console.error("/api/signup/code error:", err?.message); return res.status(500).json({ ok: false, error: "We couldn't send the code. Please try again." }) }
})

app.post("/api/customer/signup", requireSignupCode, async (req, res) => {
  try {
    const { fullName, email, password } = req.body || {}
    if (!email || !password) {
      return res.status(400).json({ ok: false, code: "MISSING_FIELDS", error: "Please enter an email and password." })
    }
    if (String(password).length < 8) {
      return res.status(400).json({ ok: false, code: "WEAK_PASSWORD", error: "Password must be at least 8 characters." })
    }

    const normalizedEmail = normalizeEmail(email)

    const { data: existingCustomer } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizedEmail)
      .maybeSingle()
    if (existingCustomer) {
      return res.status(400).json({ ok: false, code: "EMAIL_IN_USE", error: "An account with this email already exists. Please log in instead." })
    }

    const { data: existingMover } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", normalizedEmail)
      .maybeSingle()
    if (existingMover) {
      return res.status(400).json({ ok: false, code: "EMAIL_IS_MOVER", error: "This email is registered as a mover partner account. Please use a different email for your customer account." })
    }

    const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
    })

    if (authErr || !authUser?.user) {
      const msg = String(authErr?.message || "").toLowerCase()
      const alreadyExists = msg.includes("already") || msg.includes("exists") || msg.includes("registered") || msg.includes("duplicate")
      return res.status(400).json({
        ok: false,
        code: alreadyExists ? "EMAIL_IN_USE" : "SIGNUP_FAILED",
        error: alreadyExists
          ? "This email already has a PackRocket account. Try logging in instead."
          : "We couldn't create your account. Please try again.",
      })
    }

    const user = authUser.user

    const { data: customerRow, error: insertErr } = await supabase
      .from("customers")
      .insert([{
        id: user.id,
        email: normalizedEmail,
        full_name: fullName || "",
      }])
      .select("*")
      .single()

    if (insertErr) {
      try { await supabase.auth.admin.deleteUser(user.id) } catch {}
      return res.status(400).json({ ok: false, code: "PROFILE_UPSERT_FAILED", error: "We couldn't finish setting up your account. Please try again." })
    }

    try {
      const baseUrl = process.env.PUBLIC_URL || "https://packrocket.co"
      await resend.emails.send({
        from: "PackRocket <noreply@packrocket.co>",
        to: [normalizedEmail],
        subject: "Welcome to PackRocket! 🎉",
        text:
          `Hi ${fullName || "there"},\n\n` +
          `Thanks for signing up with PackRocket! You're all set to search for movers, ` +
          `message them directly, and keep track of your upcoming move.\n\n` +
          `Head back to PackRocket any time to get started:\n${baseUrl}/results\n\n` +
          `Welcome aboard!\n– The PackRocket Team`,
      })
    } catch (welcomeErr) {
      console.error("Customer welcome email failed (non-fatal):", welcomeErr?.message)
    }

    return res.json({ ok: true, customer: mapCustomerToPublic(customerRow) })
  } catch (err) {
    console.error("/api/customer/signup error:", err)
    return res.status(500).json({ ok: false, code: "SIGNUP_FAILED", error: "Signup failed. Please try again." })
  }
})

/* ── Customer login ── */
app.post("/api/customer/login", async (req, res) => {
  try {
    const { email, password } = req.body || {}
    if (!email || !password) return res.status(400).json({ ok: false, error: "Missing fields" })

    const normalizedEmail = normalizeEmail(email)
    const { data, error } = await getSupabaseAuth().auth.signInWithPassword({ email: normalizedEmail, password })

    if (error || !data?.user) {
      const msg = String(error?.message || "").toLowerCase()
      const badCreds = msg.includes("invalid") || msg.includes("credentials") || msg.includes("password") || msg.includes("not found")
      return res.status(400).json({
        ok: false,
        error: badCreds ? "Incorrect email or password. Please try again." : "Login failed. Please try again.",
      })
    }

    const { data: customerRow } = await supabase
      .from("customers")
      .select("*")
      .eq("id", data.user.id)
      .maybeSingle()

    if (!customerRow) {
      // This account exists in Supabase auth but has no customer profile —
      // most likely it's a mover account trying to log into the customer flow.
      return res.status(400).json({ ok: false, error: "We couldn't find a customer account for this email." })
    }

    return res.json({ ok: true, customer: mapCustomerToPublic(customerRow), accessToken: data.session?.access_token || "", refreshToken: data.session?.refresh_token || "" })
  } catch (err) {
    console.error("/api/customer/login error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Refresh session from the database. Called on every app load to
   correct any stale cached session (e.g. an avatar upload whose result
   never made it back to localStorage because the tab navigated away
   mid-request) — the cache is a starting point, this is the source of
   truth. ── */
app.get("/api/customer/me", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("*")
      .eq("email", email)
      .maybeSingle()

    if (!customerRow) return res.status(404).json({ ok: false, error: "Account not found" })

    return res.json({ ok: true, customer: mapCustomerToPublic(customerRow) })
  } catch (err) {
    console.error("/api/customer/me error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Update customer profile ── */
app.post("/api/customer/update-profile", async (req, res) => {
  try {
    const { email, fullName, phone } = req.body || {}
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const updates = { updated_at: new Date().toISOString() }
    if (fullName !== undefined) updates.full_name = fullName
    if (phone !== undefined) updates.phone = phone

    const { data, error } = await supabase
      .from("customers")
      .update(updates)
      .eq("email", normalizeEmail(email))
      .select("*")
      .single()

    if (error || !data) return res.status(500).json({ ok: false, error: "Failed to update profile" })

    return res.json({ ok: true, customer: mapCustomerToPublic(data) })
  } catch (err) {
    console.error("/api/customer/update-profile error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Upload customer avatar ── */
app.post("/api/customer/avatar", upload.single("file"), realImage, matchSignedInEmail, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email)
    const file = req.file
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    if (!file) return res.status(400).json({ ok: false, error: "Missing file" })

    const ext = (file.originalname || "avatar.jpg").split(".").pop()
    const safeEmail = fileFolder(email)
    const filePath = `customers/${safeEmail}/${Date.now()}-avatar.${ext}`

    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(filePath, file.buffer, {
        contentType: file.mimetype || "image/jpeg",
        upsert: false,
      })

    if (uploadError) return res.status(500).json({ ok: false, error: "Failed to upload photo" })

    const { data: { publicUrl } } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(filePath)
    if (!publicUrl) return res.status(500).json({ ok: false, error: "Could not get public URL" })

    await supabase.from("customers").update({ avatar_url: publicUrl, updated_at: new Date().toISOString() }).eq("email", email)

    return res.json({ ok: true, url: publicUrl })
  } catch (err) {
    console.error("/api/customer/avatar error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Delete customer account ── */
app.post("/api/customer/delete-account", async (req, res) => {
  try {
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const normalizedEmail = normalizeEmail(email)
    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizedEmail)
      .maybeSingle()

    if (!customerRow) return res.status(404).json({ ok: false, error: "Account not found" })

    await supabase.from("saved_movers").delete().eq("customer_id", customerRow.id)
    await supabase.from("customers").delete().eq("id", customerRow.id)
    try { await supabase.auth.admin.deleteUser(customerRow.id) } catch (e) {
      console.warn("Auth user delete failed (non-fatal):", e?.message)
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/customer/delete-account error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Saved movers: list ── */
app.get("/api/customer/saved-movers", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", email)
      .maybeSingle()
    if (!customerRow) return res.json({ ok: true, movers: [] })

    const { data: saved, error } = await supabase
      .from("saved_movers")
      .select("id, mover_id, created_at")
      .eq("customer_id", customerRow.id)
      .order("created_at", { ascending: false })

    if (error || !saved?.length) return res.json({ ok: true, movers: [] })

    const moverIds = saved.map((s) => s.mover_id)
    const { data: movers } = await supabase
      .from("movers")
      .select("*")
      .in("id", moverIds)

    const moversById = Object.fromEntries((movers || []).map((m) => [m.id, m]))
    const results = saved
      .filter((s) => moversById[s.mover_id])
      .map((s) => mapMoverToAirtableShape(moversById[s.mover_id]))

    return res.json({ ok: true, movers: results })
  } catch (err) {
    console.error("/api/customer/saved-movers GET error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Saved movers: add ── */
app.post("/api/customer/saved-movers", async (req, res) => {
  try {
    const { email, moverId } = req.body || {}
    if (!email || !moverId) return res.status(400).json({ ok: false, error: "Missing email or moverId" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizeEmail(email))
      .maybeSingle()
    if (!customerRow) return res.status(404).json({ ok: false, error: "Account not found" })

    const { error } = await supabase
      .from("saved_movers")
      .upsert([{ customer_id: customerRow.id, mover_id: moverId }], { onConflict: "customer_id,mover_id" })

    if (error) return res.status(500).json({ ok: false, error: "Failed to save mover" })

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/customer/saved-movers POST error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Saved movers: remove ── */
app.delete("/api/customer/saved-movers", async (req, res) => {
  try {
    const { email, moverId } = req.body || {}
    if (!email || !moverId) return res.status(400).json({ ok: false, error: "Missing email or moverId" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizeEmail(email))
      .maybeSingle()
    if (!customerRow) return res.status(404).json({ ok: false, error: "Account not found" })

    await supabase
      .from("saved_movers")
      .delete()
      .eq("customer_id", customerRow.id)
      .eq("mover_id", moverId)

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/customer/saved-movers DELETE error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Shared helper: fetch this customer's leads (used for both
   "upcoming moves" and "messages", since they're the same underlying
   leads table — a lead is created any time a customer sends a request
   or message to a mover via /api/leads or /api/message). ── */
async function fetchCustomerLeads(email) {
  const { data: leadsRows, error } = await supabase
    .from("leads")
    .select("id, mover_id, move_date, pickup_address, dropoff_address, home_size, notes, preferred_time, sent_status, sent_at, created_at, status, items, offer_pricing, offer_total, offer_rate, offer_hours, offer_window, offer_message, offered_at, booked_at, connected_at")
    .ilike("customer_email", likeExact(email))
    .order("created_at", { ascending: false })
    .limit(100)

  if (error || !leadsRows?.length) return []

  const moverIds = [...new Set(leadsRows.map((l) => l.mover_id).filter(Boolean))]
  const { data: profileRows } = moverIds.length
    ? await supabase.from("profiles").select("id, business_name, full_name, logo_url, phone_e164, email").in("id", moverIds)
    : { data: [] }
  const profilesById = Object.fromEntries((profileRows || []).map((m) => [m.id, m]))

  // profiles (mover accounts) and movers (public listing rows with
  // hero photo / verified / rating) are separate tables kept in sync by
  // email — join through that to get the listing-facing fields.
  const moverEmails = [...new Set((profileRows || []).map((m) => m.email).filter(Boolean))]
  const { data: listingRows } = moverEmails.length
    ? await supabase.from("movers").select("id, name, email, hero_photo_url, verified, truck_color, truck_font, truck_line1, truck_line2, insurance_status").in("email", moverEmails)
    : { data: [] }
  const listingByEmail = Object.fromEntries(
    (listingRows || []).map((m) => [String(m.email || "").toLowerCase(), m])
  )

  // Thread metadata (last message + unread-from-mover count) so the
  // customer's Messages list can show a live preview, same as the mover
  // dashboard does in GET /api/messages.
  const leadIds = leadsRows.map((l) => l.id)
  let lastByLead = {}
  let unreadByLead = {}
  if (leadIds.length) {
    const { data: threadRows } = await supabase
      .from("lead_messages")
      .select("lead_id, sender_type, body, created_at, read_at")
      .in("lead_id", leadIds)
      .order("created_at", { ascending: true })
    for (const m of threadRows || []) {
      lastByLead[m.lead_id] = m
      if (m.sender_type === "mover" && !m.read_at) {
        unreadByLead[m.lead_id] = (unreadByLead[m.lead_id] || 0) + 1
      }
    }
  }

  const reviewByLead = await reviewsForLeads(leadIds), today = todayCT()
  return leadsRows.map((l) => {
    const mover = profilesById[l.mover_id]
    const listing = mover?.email ? listingByEmail[String(mover.email).toLowerCase()] : null
    return {
      id: l.id,
      moverId: l.mover_id,
      moverName: mover ? (mover.business_name || mover.full_name || "Mover") : "Mover",
      moverLogo: mover?.logo_url || "",
      moverPhoto: listing?.hero_photo_url || "",
      moverVerified: !!listing?.verified,
      // The phone number is shared once the customer connects.
      moverPhone: isConnected(l) ? (mover?.phone_e164 || "") : "",
      connected: isConnected(l),
      listingId: listing?.id || null,
      truckColor: listing?.truck_color || "",
      truckFont: listing?.truck_font || "",
      truckLine1: listing?.truck_line1 || "",
      truckLine2: listing?.truck_line2 || "",
      status: l.status || "sent",
      preferredTime: l.preferred_time || "",
      items: l.items || null,
      offer: l.offered_at ? {
        pricing: l.offer_pricing, total: l.offer_total !== null ? Number(l.offer_total) : null,
        rate: l.offer_rate !== null ? Number(l.offer_rate) : null, hours: l.offer_hours !== null ? Number(l.offer_hours) : null,
        window: l.offer_window || "", message: l.offer_message || "", offeredAt: l.offered_at,
      } : null,
      bookedAt: l.booked_at || null,
      moveDate: l.move_date,
      pickupAddress: l.pickup_address,
      dropoffAddress: l.dropoff_address,
      homeSize: l.home_size,
      notes: l.notes,
      sentStatus: l.sent_status,
      createdAt: l.created_at,
      lastMessage: lastByLead[l.id]
        ? { body: lastByLead[l.id].body, senderType: lastByLead[l.id].sender_type, createdAt: lastByLead[l.id].created_at }
        : null,
      unreadCount: unreadByLead[l.id] || 0,
      review: reviewByLead[l.id] || null,
      // A review opens once a booked move's day has come.
      canReview: ["booked", "completed"].includes(l.status) && !!l.move_date && l.move_date <= today && !reviewByLead[l.id],
    }
  })
}

/* ── Upcoming / past moves ── */
app.get("/api/customer/moves", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    let leads = await fetchCustomerLeads(email)
    const { data: gone } = leads.length ? await supabase.from("thread_state").select("lead_id").eq("user_email", email).in("lead_id", leads.map((l) => l.id)).not("history_hidden_at", "is", null) : { data: [] }
    const hiddenIds = new Set((gone || []).map((g) => g.lead_id))
    leads = leads.filter((l) => !hiddenIds.has(l.id))
    const today = new Date().toISOString().slice(0, 10)
    return res.json({
      ok: true,
      upcoming: leads.filter((l) => l.moveDate && l.moveDate >= today),
      past: leads.filter((l) => !l.moveDate || l.moveDate < today),
    })
  } catch (err) {
    console.error("/api/customer/moves error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Recent messages / requests sent by this customer ── */
app.get("/api/customer/messages", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })
    const leads = await fetchCustomerLeads(email)
    return res.json({ ok: true, messages: leads })
  } catch (err) {
    console.error("/api/customer/messages error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Reviews left by this customer (across all movers) ── */
app.get("/api/customer/reviews", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", email)
      .maybeSingle()
    if (!customerRow) return res.json({ ok: true, reviews: [] })

    const { data: reviewRows, error } = await supabase
      .from("reviews")
      .select("id, mover_id, rating, comment, created_at")
      .eq("customer_id", customerRow.id)
      .order("created_at", { ascending: false })

    if (error || !reviewRows?.length) return res.json({ ok: true, reviews: [] })

    const moverIds = [...new Set(reviewRows.map((r) => r.mover_id).filter(Boolean))]
    const { data: movers } = moverIds.length
      ? await supabase.from("movers").select("id, name, logo_url").in("id", moverIds)
      : { data: [] }
    const moversById = Object.fromEntries((movers || []).map((m) => [m.id, m]))

    const reviews = reviewRows.map((r) => ({
      id: r.id,
      moverId: r.mover_id,
      moverName: moversById[r.mover_id]?.name || "Mover",
      moverLogo: moversById[r.mover_id]?.logo_url || "",
      rating: r.rating,
      comment: r.comment,
      createdAt: r.created_at,
    }))

    return res.json({ ok: true, reviews })
  } catch (err) {
    console.error("/api/customer/reviews error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Edit an existing review (only the customer who wrote it) ── */
app.post("/api/reviews/:id/update", async (req, res) => {
  try {
    const { id } = req.params
    const { email, rating, comment } = req.body || {}
    if (!id || !email) return res.status(400).json({ ok: false, error: "Missing id or email" })
    if (rating !== undefined && (rating < 1 || rating > 5)) {
      return res.status(400).json({ ok: false, error: "Rating must be 1-5" })
    }

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizeEmail(email))
      .maybeSingle()
    if (!customerRow) return res.status(404).json({ ok: false, error: "Account not found" })

    const { data: existingReview } = await supabase
      .from("reviews")
      .select("id, mover_id, customer_id")
      .eq("id", id)
      .maybeSingle()
    if (!existingReview) return res.status(404).json({ ok: false, error: "Review not found" })
    if (existingReview.customer_id !== customerRow.id) {
      return res.status(403).json({ ok: false, error: "You can only edit your own reviews" })
    }

    const updates = {}
    if (rating !== undefined) updates.rating = Number(rating)
    if (comment !== undefined) updates.comment = comment

    const { error } = await supabase.from("reviews").update(updates).eq("id", id)
    if (error) return res.status(500).json({ ok: false, error: "Failed to update review" })

    // Re-average the mover's rating since this review's score may have changed.
    try {
      const { data: allReviews } = await supabase
        .from("reviews")
        .select("rating")
        .eq("mover_id", existingReview.mover_id)
      if (allReviews?.length) {
        const avg = allReviews.reduce((s, r) => s + r.rating, 0) / allReviews.length
        await supabase.from("movers").update({ rating: parseFloat(avg.toFixed(1)) }).eq("id", existingReview.mover_id)
      }
    } catch (ratingErr) {
      console.error("Rating sync failed:", ratingErr?.message)
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/reviews/:id/update error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Track a mover profile view (call this when a logged-in customer
   opens a mover's profile) ── */
app.post("/api/customer/mover-view", async (req, res) => {
  try {
    const { email, moverId } = req.body || {}
    if (!email || !moverId) return res.status(400).json({ ok: false, error: "Missing email or moverId" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", normalizeEmail(email))
      .maybeSingle()
    if (!customerRow) return res.json({ ok: true }) // guests just no-op, not an error

    const { error } = await supabase
      .from("mover_views")
      .upsert(
        [{ customer_id: customerRow.id, mover_id: moverId, viewed_at: new Date().toISOString() }],
        { onConflict: "customer_id,mover_id" }
      )
    if (error) return res.status(500).json({ ok: false, error: "Failed to record view" })

    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/customer/mover-view error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* ── Recently viewed movers ── */
app.get("/api/customer/recently-viewed", async (req, res) => {
  try {
    const email = normalizeEmail(req.query.email)
    if (!email) return res.status(400).json({ ok: false, error: "Missing email" })

    const { data: customerRow } = await supabase
      .from("customers")
      .select("id")
      .eq("email", email)
      .maybeSingle()
    if (!customerRow) return res.json({ ok: true, movers: [] })

    const { data: viewRows, error } = await supabase
      .from("mover_views")
      .select("mover_id, viewed_at")
      .eq("customer_id", customerRow.id)
      .order("viewed_at", { ascending: false })
      .limit(10)

    if (error || !viewRows?.length) return res.json({ ok: true, movers: [] })

    const moverIds = viewRows.map((v) => v.mover_id)
    const { data: movers } = await supabase.from("movers").select("*").in("id", moverIds)
    const moversById = Object.fromEntries((movers || []).map((m) => [m.id, m]))

    // Preserve most-recently-viewed-first order
    const results = viewRows
      .filter((v) => moversById[v.mover_id])
      .map((v) => mapMoverToAirtableShape(moversById[v.mover_id]))

    return res.json({ ok: true, movers: results })
  } catch (err) {
    console.error("/api/customer/recently-viewed error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- Service area --------------------
   A mover lists the towns they serve as plain text, one per line. This finds
   each one on the map near the mover's base (the same name can exist in many
   states), keeps the results so it only looks them up once, and pulls notes
   like "Out of state moves" out as long-distance service. Nothing is assumed:
   a town that can't be placed is returned by name only.
   ------------------------------------------------------- */
const US_STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" }
const stateName = (v) => { const t = String(v || "").trim(); if (!t) return ""; const up = t.toUpperCase(); return US_STATES[up] || Object.values(US_STATES).find((n) => n.toLowerCase() === t.toLowerCase()) || t }
const LONG_DISTANCE = /(out[\s-]*of[\s-]*state|interstate|long[\s-]*distance|cross[\s-]*country|nationwide|state[\s-]*to[\s-]*state|anywhere in the (us|u\.s\.|country))/i

// Service areas are stored one per line. A line like "Daphne, AL" is one town in one state;
// older free-text lists separated by commas are still read as one town per comma.
function serviceEntries(text) {
  const out = []
  for (const line of String(text || "").split(/[\n;]+/).map((x) => x.trim()).filter(Boolean)) {
    if (/^[^,]+,\s*[A-Za-z]{2}$/.test(line)) out.push(line.replace(/\s*,\s*/, ", "))
    else out.push(...line.split(",").map((x) => x.trim()).filter(Boolean))
  }
  return out
}

/* US cities and towns, from the bundled ZIP code list (no lookups over the network).
   Each city appears once per state, at the middle of its ZIP codes. */
let CITY_INDEX = null
function cityIndex() {
  if (CITY_INDEX) return CITY_INDEX
  const byKey = new Map()
  for (const z of Object.values(require("zipcodes").codes)) {
    if (z.country !== "US" || !US_STATES[z.state] || !isFinite(z.latitude)) continue
    const name = String(z.city).replace(/\b\w/g, (c) => c.toUpperCase()), key = name.toLowerCase() + "|" + z.state
    const c = byKey.get(key) || { name, state: z.state, lat: 0, lng: 0, n: 0 }
    c.lat += z.latitude; c.lng += z.longitude; c.n++
    byKey.set(key, c)
  }
  CITY_INDEX = [...byKey.values()].map((c) => ({ name: c.name, state: c.state, lat: +(c.lat / c.n).toFixed(4), lng: +(c.lng / c.n).toFixed(4), size: c.n, key: c.name.toLowerCase() }))
  return CITY_INDEX
}
function findCity(name, state) {
  const k = String(name || "").trim().toLowerCase(), st = String(state || "").trim().toUpperCase()
  return cityIndex().find((c) => c.key === k && c.state === st) || null
}

async function placeTown(name, base) {
  const exact = String(name).match(/^(.+),\s*([A-Za-z]{2})$/)
  if (exact) { const c = findCity(exact[1], exact[2]); if (c) return { name: c.name, lat: c.lat, lng: c.lng, state: stateName(c.state) } }
  const near = (lat, lng) => !base || haversineMiles(base.lat, base.lng, lat, lng) <= Math.max(150, (base.radius || 50) * 3)
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      const bounds = base ? `&bounds=${base.lat - 2},${base.lng - 2.5}|${base.lat + 2},${base.lng + 2.5}` : ""
      const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(name)}&components=country:US${bounds}&key=${process.env.GOOGLE_MAPS_API_KEY}`, { signal: AbortSignal.timeout(8000) })
      const j = await r.json()
      for (const g of j.results || []) {
        const { lat, lng } = g.geometry.location
        if (!near(lat, lng)) continue
        const st = (g.address_components || []).find((c) => c.types.includes("administrative_area_level_1"))
        return { name, lat, lng, state: stateName(st?.short_name || st?.long_name) }
      }
    } catch (e) { console.warn("Service area geocode (Google) failed:", e.message) }
  }
  try {
    const box = base ? `&viewbox=${base.lng - 2.5},${base.lat + 2},${base.lng + 2.5},${base.lat - 2}&bounded=1` : ""
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=5&countrycodes=us&q=${encodeURIComponent(name)}${box}`, { headers: { "User-Agent": "PackRocket/1.0 (support@packrocket.co)" }, signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    for (const g of j || []) {
      const lat = parseFloat(g.lat), lng = parseFloat(g.lon)
      if (!near(lat, lng)) continue
      return { name, lat, lng, state: stateName(g.address?.state) }
    }
  } catch (e) { console.warn("Service area geocode (Nominatim) failed:", e.message) }
  return null
}

app.get("/api/movers/:id/service-area", async (req, res) => {
  try {
    const { data: m } = await supabase.from("movers").select("id, city, state, zip, lat, lng, service_radius_miles, service_areas, service_area_cache, moves_local, moves_long_distance, moves_interstate").eq("id", req.params.id).maybeSingle()
    if (!m) return res.status(404).json({ ok: false, error: "Mover not found" })
    const radius = Number(m.service_radius_miles) || null
    const base = isFinite(m.lat) && isFinite(m.lng) && m.lat !== null ? { lat: m.lat, lng: m.lng, radius: radius || 50, city: String(m.city || "").trim(), state: stateName(m.state) } : null
    const entries = serviceEntries(m.service_areas)
    const longDistance = entries.filter((x) => LONG_DISTANCE.test(x))
    const towns = [...new Set(entries.filter((x) => !LONG_DISTANCE.test(x)))].slice(0, 80)
    const key = areaKey(towns, base)
    let points = m.service_area_cache?.key === key ? m.service_area_cache.points : null
    if (!points) {
      points = []
      for (const t of towns) points.push((await placeTown(t, base)) || { name: t, lat: null, lng: null, state: "" })
      await supabase.from("movers").update({ service_area_cache: { key, points, at: new Date().toISOString() } }).eq("id", m.id)
    }
    const placed = points.filter((p) => p.lat !== null)
    const states = [...new Set([...placed.map((p) => p.state), ...(base?.state && !placed.length ? [base.state] : [])].filter(Boolean))]
    return res.json({
      ok: true,
      base: base && { lat: base.lat, lng: base.lng, city: base.city, state: base.state },
      radiusMiles: radius,
      towns: points,
      states,
      longDistance: longDistance.length > 0 || m.moves_long_distance === true || m.moves_interstate === true,
      longDistanceNotes: longDistance,
      moveTypes: { local: m.moves_local !== false, longDistance: m.moves_long_distance === true || (m.moves_long_distance === null && longDistance.length > 0), interstate: m.moves_interstate === true || (m.moves_interstate === null && longDistance.some((x) => /state|interstate|nationwide|country/i.test(x))) },
    })
  } catch (err) {
    console.error("/api/movers/:id/service-area error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

const areaKey = (towns, base) => JSON.stringify([towns, base && [base.lat, base.lng]])

// City search for the app: "dap" or "daphne, al" -> matching US cities with their state.
app.get("/api/places", (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 60)
  const [namePart, statePart] = q.split(",").map((x) => (x || "").trim())
  if (namePart.length < 2) return res.json({ ok: true, places: [] })
  const st = statePart ? (statePart.length === 2 ? statePart.toUpperCase() : Object.keys(US_STATES).find((k) => US_STATES[k].toLowerCase().startsWith(statePart))) : null
  const hits = cityIndex().filter((c) => c.key.startsWith(namePart) && (!st || c.state === st))
    .sort((a, b) => (b.key === namePart) - (a.key === namePart) || b.size - a.size)
    .slice(0, 8)
  return res.json({ ok: true, places: hits.map((c) => ({ name: c.name, state: c.state, stateName: US_STATES[c.state], lat: c.lat, lng: c.lng })) })
})

// The signed-in mover's own row. These routes are new and app-only, so they always require sign-in.
async function ownMover(req) {
  const email = await signedInEmail(req)
  if (!email) return { status: 401, body: { ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." } }
  const { data: m } = await supabase.from("movers").select("id, email, lat, lng, service_radius_miles, service_areas, moves_local, moves_long_distance, moves_interstate").ilike("email", likeExact(email)).maybeSingle()
  if (!m) return { status: 404, body: { ok: false, code: "NO_MOVER_PROFILE", error: "We couldn't find your mover profile. Finish setting it up first." } }
  return { m }
}

/* -------------------- App passwords --------------------
   The app resets passwords with a 6-digit code sent by email (no website or app links needed),
   and changes them only for a signed-in person who types their current password. Accounts that
   only use Sign in with Apple or Google have no password; they're told so instead.
   ------------------------------------------------------- */
const resetTries = new Map() // email -> { n, until }
// A throwaway auth client for checking a code or password, so no session is kept between requests.
const freshAuth = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
const passwordOk = (pw) => typeof pw === "string" && pw.length >= 8 && pw.length <= 72 && /[A-Za-z]/.test(pw) && /\d/.test(pw)
const PASSWORD_RULE = "Use at least 8 characters, with a letter and a number."
async function userByEmail(email) {
  const { data: prof } = await supabase.from("profiles").select("id").eq("email", email).maybeSingle()
  let id = prof?.id
  if (!id) { const { data: c } = await supabase.from("customers").select("id").eq("email", email).maybeSingle(); id = c?.id }
  if (!id) return null
  const { data } = await supabase.auth.admin.getUserById(id)
  return data?.user || null
}
const providersOf = (u) => [...new Set([...(u?.app_metadata?.providers || []), ...(u?.identities || []).map((i) => i.provider)])]

app.post("/api/app/forgot-password", async (req, res) => {
  // Always answers the same way, so this can't be used to find out who has an account.
  const done = () => res.json({ ok: true, message: "If that email has a PackRocket account, we sent it a code." })
  try {
    const email = normalizeEmail(req.body?.email)
    if (!email || !email.includes("@")) return res.status(400).json({ ok: false, error: "Enter the email you signed up with." })
    const u = await userByEmail(email)
    if (!u) return done()
    const providers = providersOf(u)
    if (!providers.includes("email")) {
      const via = providers.includes("apple") ? "Apple" : providers.includes("google") ? "Google" : "Apple or Google"
      await resend.emails.send({ from: "PackRocket <noreply@packrocket.co>", to: [email], subject: "How to sign in to PackRocket",
        text: `Hi,\n\nSomeone asked to reset the password for this PackRocket account. Your account doesn't use a password: you sign in with ${via}.\n\nOpen PackRocket and tap "Continue with ${via}".\n\nIf you didn't ask, you can ignore this email.\n\n– PackRocket` }).catch((e) => console.error("Reset email failed:", e?.message))
      return done()
    }
    const { data, error } = await supabase.auth.admin.generateLink({ type: "recovery", email })
    const code = data?.properties?.email_otp
    if (error || !code) { console.error("Reset code failed:", error?.message); return done() }
    resetTries.delete(email)
    await resend.emails.send({ from: "PackRocket <noreply@packrocket.co>", to: [email], subject: `Your PackRocket code: ${code}`,
      text: `Hi,\n\nYour code to reset your PackRocket password is:\n\n${code}\n\nType it in the app. It works for 1 hour.\n\nIf you didn't ask for this, you can ignore this email. Your password won't change.\n\n– PackRocket`,
      html: `<p>Hi,</p><p>Your code to reset your PackRocket password is:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p><p>Type it in the app. It works for 1 hour.</p><p>If you didn't ask for this, you can ignore this email. Your password won't change.</p><p>– PackRocket</p>` })
    return done()
  } catch (err) { console.error("/api/app/forgot-password error:", err); return done() }
})

app.post("/api/app/reset-password", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email), code = String(req.body?.code || "").replace(/\s/g, ""), pw = req.body?.newPassword
    if (!email || !/^\d{6,10}$/.test(code)) return res.status(400).json({ ok: false, error: "Enter the code from the email." })
    if (!passwordOk(pw)) return res.status(400).json({ ok: false, error: PASSWORD_RULE })
    const t = resetTries.get(email) || { n: 0, until: 0 }
    if (t.n >= 5 && Date.now() < t.until) return res.status(429).json({ ok: false, error: "Too many tries. Ask for a new code in a few minutes." })
    const { data, error } = await freshAuth().auth.verifyOtp({ email, token: code, type: "recovery" })
    if (error || !data?.user) {
      resetTries.set(email, { n: t.n + 1, until: Date.now() + 10 * 60 * 1000 })
      return res.status(400).json({ ok: false, code: "BAD_CODE", error: "That code didn't work. Check it, or ask for a new one." })
    }
    resetTries.delete(email)
    const { error: upErr } = await supabase.auth.admin.updateUserById(data.user.id, { password: pw })
    if (upErr) return res.status(500).json({ ok: false, error: "We couldn't save your new password. Please try again." })
    return res.json({ ok: true })
  } catch (err) { console.error("/api/app/reset-password error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Whether the signed-in account has a password, so the app can offer the right option.
app.get("/api/account/security", async (req, res) => {
  try {
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)
    const { data } = m ? await supabase.auth.getUser(m[1]) : { data: null }
    if (!data?.user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: full } = await supabase.auth.admin.getUserById(data.user.id)
    const providers = providersOf(full?.user || data.user)
    return res.json({ ok: true, hasPassword: providers.includes("email"), providers })
  } catch (err) { console.error("/api/account/security error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Change password: signed in, and the current password must be right.
app.post("/api/account/password", async (req, res) => {
  try {
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)
    const { data } = m ? await supabase.auth.getUser(m[1]) : { data: null }
    const user = data?.user
    if (!user?.email) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { currentPassword, newPassword } = req.body || {}
    if (!passwordOk(newPassword)) return res.status(400).json({ ok: false, error: PASSWORD_RULE })
    if (currentPassword === newPassword) return res.status(400).json({ ok: false, error: "Pick a password that's different from your current one." })
    const { error: checkErr } = await freshAuth().auth.signInWithPassword({ email: user.email, password: String(currentPassword || "") })
    if (checkErr) return res.status(400).json({ ok: false, code: "WRONG_PASSWORD", error: "Your current password isn't right." })
    const { error: upErr } = await supabase.auth.admin.updateUserById(user.id, { password: newPassword })
    if (upErr) return res.status(500).json({ ok: false, error: "We couldn't save your new password. Please try again." })
    return res.json({ ok: true })
  } catch (err) { console.error("/api/account/password error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// The services a mover offers, by category id. The ids come from the app's one shared list.
app.get("/api/mover/services", async (req, res) => {
  try {
    const { m, status, body } = await ownMover(req)
    if (!m) return res.status(status).json(body)
    const { data } = await supabase.from("movers").select("service_ids, services").eq("id", m.id).maybeSingle()
    return res.json({ ok: true, ids: data?.service_ids ?? null, legacy: data?.services || "" })
  } catch (err) { console.error("GET /api/mover/services error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.put("/api/mover/services", async (req, res) => {
  try {
    const { m, status, body } = await ownMover(req)
    if (!m) return res.status(status).json(body)
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((x) => String(x).trim().toLowerCase()))]
    if (ids.length > 30 || ids.some((x) => !/^[a-z][a-z-]{1,30}$/.test(x))) return res.status(400).json({ ok: false, error: "Those services don't look right. Pick them from the list." })
    const { error } = await supabase.from("movers").update({ service_ids: ids }).eq("id", m.id)
    if (error) { console.error("Save services failed:", error); return res.status(500).json({ ok: false, error: "We couldn't save that. Please try again." }) }
    return res.json({ ok: true, ids })
  } catch (err) { console.error("PUT /api/mover/services error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// A mover's service areas, for editing in the app.
app.get("/api/mover/service-areas", async (req, res) => {
  try {
    const { m, status, body } = await ownMover(req)
    if (!m) return res.status(status).json(body)
    const entries = serviceEntries(m.service_areas), notes = entries.filter((x) => LONG_DISTANCE.test(x))
    const towns = []
    for (const e of entries.filter((x) => !LONG_DISTANCE.test(x))) {
      const exact = e.match(/^(.+),\s*([A-Za-z]{2})$/), c = exact ? findCity(exact[1], exact[2]) : null
      towns.push(c ? { name: c.name, state: c.state, lat: c.lat, lng: c.lng } : { name: e, state: "", lat: null, lng: null })
    }
    return res.json({ ok: true, towns, moveTypes: {
      local: m.moves_local !== false,
      longDistance: m.moves_long_distance ?? notes.length > 0,
      interstate: m.moves_interstate ?? notes.some((x) => /state|interstate|nationwide|country/i.test(x)),
    } })
  } catch (err) {
    console.error("GET /api/mover/service-areas error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

// Saves the towns (checked against the city list, so only real places are stored) and the kinds of moves.
app.put("/api/mover/service-areas", async (req, res) => {
  try {
    const { m, status, body } = await ownMover(req)
    if (!m) return res.status(status).json(body)
    const raw = Array.isArray(req.body?.towns) ? req.body.towns : []
    if (raw.length > 80) return res.status(400).json({ ok: false, error: "That's a lot of places. Keep it to 80 or fewer." })
    const seen = new Set(), towns = []
    for (const t of raw) {
      const c = findCity(t?.name, t?.state)
      if (!c) return res.status(400).json({ ok: false, error: `We couldn't find ${String(t?.name || "a place")}${t?.state ? ", " + t.state : ""}. Pick it from the search list.` })
      const k = c.key + "|" + c.state
      if (seen.has(k)) continue
      seen.add(k); towns.push(c)
    }
    const types = req.body?.moveTypes || {}
    const local = types.local !== false, longDistance = types.longDistance === true, interstate = types.interstate === true
    if (!local && !longDistance && !interstate) return res.status(400).json({ ok: false, error: "Pick at least one kind of move you take." })
    if (!towns.length) return res.status(400).json({ ok: false, error: "Add at least one city you serve." })
    const lines = towns.map((c) => `${c.name}, ${c.state}`)
    // Keep the customer map fast: store the places now so nothing has to be looked up later.
    const base = isFinite(m.lat) && m.lat !== null ? { lat: m.lat, lng: m.lng } : null
    const cache = { key: areaKey(lines, base), points: towns.map((c) => ({ name: c.name, lat: c.lat, lng: c.lng, state: stateName(c.state) })), at: new Date().toISOString() }
    const { error } = await supabase.from("movers").update({ service_areas: lines.join("\n"), service_area_cache: cache, moves_local: local, moves_long_distance: longDistance, moves_interstate: interstate }).eq("id", m.id)
    if (error) { console.error("Save service areas failed:", error); return res.status(500).json({ ok: false, error: "We couldn't save that. Please try again." }) }
    return res.json({ ok: true, saved: towns.length, moverId: m.id })
  } catch (err) {
    console.error("PUT /api/mover/service-areas error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

/* -------------------- One account, two sides --------------------
   In the app a person signs in once. They can plan a move, and they can
   also run a moving business from the same account. New movers start
   unlisted: PackRocket looks them over before customers can see them.
   ------------------------------------------------------------------ */
const crypto = require("crypto")
const ADMIN_TO = () => process.env.ADMIN_EMAIL || "support@packrocket.co"
// No guessable fallback: with neither secret set, links are signed with a random key and stop working.
const APPROVAL_KEY = process.env.CRON_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || crypto.randomBytes(32)
const approvalSig = (id) => crypto.createHmac("sha256", APPROVAL_KEY).update("approve:" + id).digest("hex").slice(0, 32)

// Emails PackRocket a new mover to look over. The links open a page with Approve and Don't approve
// buttons; nothing changes until a button is pressed, so email link scanners can't approve anyone.
// Links are signed with a server secret, so only someone with the email can use them.
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
const reviewLink = (id) => `${process.env.API_PUBLIC_URL || "https://packrocket-api.onrender.com"}/api/admin/mover-review?id=${id}&sig=${approvalSig(id + ":review")}`
async function notifyMoverReview({ email, businessName, phoneE164, zipCode }) {
  try {
    const { data: mover } = await supabase.from("movers").select("id, name, city, state, zip, created_at, insurance_status").ilike("email", likeExact(email)).maybeSingle()
    if (!mover?.id) return
    const { data: prof } = await supabase.from("profiles").select("full_name, created_at").ilike("email", likeExact(email)).maybeSingle()
    const when = new Date(prof?.created_at || mover.created_at || Date.now()).toLocaleString("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" })
    const rows = [
      ["Business", businessName || mover.name || "-"],
      ["Owner", prof?.full_name || "-"],
      ["Email", email],
      ["Phone", phoneE164 ? phoneE164.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3") : "-"],
      ["Location", [mover.city, mover.state].filter(Boolean).join(", ") + (zipCode || mover.zip ? ` ${zipCode || mover.zip}` : "") || "-"],
      ["Registered", `${when} (Central)`],
      ["Status", "Pending approval. Not shown to customers yet."],
      ["Insurance", mover.insurance_status === "insured" ? "Says they're insured (not checked)" : mover.insurance_status === "on_request" ? "Will show it on arrival" : "Not set yet"],
    ]
    await resend.emails.send({
      from: "PackRocket <noreply@packrocket.co>",
      to: [ADMIN_TO()],
      subject: `New mover to review: ${businessName || mover.name || email}`,
      text: `A new mover joined PackRocket and is waiting for approval.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nReview and approve: ${reviewLink(mover.id)}\n`,
      html: `<p>A new mover joined PackRocket and is waiting for approval.</p><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#555">${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`).join("")}</table><p><a href="${reviewLink(mover.id)}" style="display:inline-block;padding:12px 22px;background:#00853E;color:#fff;border-radius:10px;text-decoration:none;font-weight:700">Review this mover</a></p>`,
    })
  } catch (e) { console.error("Admin review email failed:", e?.message) }
}

// A message inside the app (and, once push is set up, on the phone's lock screen).
/* -------------------- Push notifications --------------------
   Phones register an Expo push token after the person allows notifications. Sending goes
   through Expo's push service, which hands it to Apple. Tokens Apple says are dead are removed.
   ------------------------------------------------------- */
/* ---------- Notification and messaging settings ----------
   Kept per account and per side (customer or mover), in user_prefs. Push for every kind can be
   turned off. Email can too, except booking confirmations and mover approval, which are the
   records people rely on. Password and payment emails aren't covered here and always go. */
const PREF_KINDS = ["messages", "requests", "offers", "bookings", "cancellations", "reminders", "approval", "promos"]
const REQUIRED_EMAIL = ["bookings", "approval"]
function prefsDefaults() {
  const on = Object.fromEntries(PREF_KINDS.map((k) => [k, k !== "promos"]))
  return { push: { ...on }, email: { ...on }, previews: true, readReceipts: true }
}
function cleanPrefs(raw) {
  const d = prefsDefaults(), r = raw && typeof raw === "object" ? raw : {}
  for (const ch of ["push", "email"]) for (const k of PREF_KINDS) if (typeof r?.[ch]?.[k] === "boolean") d[ch][k] = r[ch][k]
  for (const k of REQUIRED_EMAIL) d.email[k] = true
  if (typeof r.previews === "boolean") d.previews = r.previews
  if (typeof r.readReceipts === "boolean") d.readReceipts = r.readReceipts
  return d
}
const prefsCache = new Map()
async function getPrefs(email, role) {
  const key = `${normalizeEmail(email)}|${role}`, hit = prefsCache.get(key)
  if (hit && hit.at > Date.now() - 30_000) return hit.prefs
  const { data } = await supabase.from("user_prefs").select("prefs").eq("user_email", normalizeEmail(email)).eq("role", role).maybeSingle()
  const prefs = cleanPrefs(data?.prefs)
  prefsCache.set(key, { at: Date.now(), prefs })
  return prefs
}
// An email that respects the person's settings. `kind` is one of PREF_KINDS.
async function notifyPref(to, role, kind, subject, text) {
  if (!to) return
  try { if (!(await getPrefs(to, role)).email[kind]) return } catch {}
  return notify(to, subject, text)
}

async function sendPush(email, title, body, url, kind, role) {
  try {
    if (!email) return
    if (kind && role) {
      const prefs = await getPrefs(email, role)
      if (!prefs.push[kind]) return
      if (kind === "messages" && !prefs.previews) body = "Open PackRocket to read it."
    }
    const { data: rows } = await supabase.from("push_tokens").select("token").ilike("user_email", likeExact(normalizeEmail(email)))
    const tokens = (rows || []).map((r) => r.token).filter((t) => /^ExponentPushToken\[.+\]$|^ExpoPushToken\[.+\]$/.test(t))
    if (!tokens.length) return
    const r = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(tokens.map((to) => ({ to, title, body, sound: "default", data: url ? { url } : {} }))),
      signal: AbortSignal.timeout(8000),
    })
    const j = await r.json().catch(() => ({}))
    const dead = (j.data || []).map((t, i) => (t?.details?.error === "DeviceNotRegistered" ? tokens[i] : null)).filter(Boolean)
    if (dead.length) await supabase.from("push_tokens").delete().in("token", dead)
  } catch (e) { console.error("Push failed (non-fatal):", e?.message) }
}

app.post("/api/push/register", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const token = String(req.body?.token || "")
    if (!/^Expo(nent)?PushToken\[[^\]]{10,200}\]$/.test(token)) return res.status(400).json({ ok: false, error: "That isn't a push token." })
    // One phone, one account at a time: the token moves to whoever is signed in now.
    await supabase.from("push_tokens").upsert({ token, user_email: user.email, platform: req.body?.platform === "android" ? "android" : "ios", updated_at: new Date().toISOString() }, { onConflict: "token" })
    return res.json({ ok: true })
  } catch (err) { console.error("/api/push/register error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.post("/api/push/unregister", async (req, res) => {
  try {
    const user = await signedInUser(req)
    const token = String(req.body?.token || "")
    if (user && token) await supabase.from("push_tokens").delete().eq("token", token).ilike("user_email", likeExact(user.email))
    return res.json({ ok: true })
  } catch (err) { console.error("/api/push/unregister error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

const KIND_PREF = { new_request: "requests", booked: "bookings", connected: "bookings", move_reminder: "reminders", mover_approved: "approval", mover_verified: "approval", cancelled: "cancellations", offer: "offers" }
async function notifyInApp(email, kind, title, body, url, role) {
  sendPush(email, title, body, url, KIND_PREF[kind], role)
  try { await supabase.from("notifications").insert([{ user_email: normalizeEmail(email), kind, title, body }]) }
  catch (e) { console.error("Notification save failed:", e?.message) }
}

async function signedInUser(req) {
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)
  if (!m) return null
  const { data, error } = await supabase.auth.getUser(m[1])
  if (error || !data?.user?.email) return null
  return { id: data.user.id, email: normalizeEmail(data.user.email), meta: data.user.user_metadata || {} }
}

async function accountFor(user) {
  const [{ data: customer }, { data: profile }, { data: mover }] = await Promise.all([
    supabase.from("customers").select("id, full_name").eq("email", user.email).maybeSingle(),
    supabase.from("profiles").select("id, full_name, business_name, approval_status").eq("email", user.email).maybeSingle(),
    supabase.from("movers").select("id, listed").ilike("email", likeExact(user.email)).maybeSingle(),
  ])
  return {
    ok: true,
    email: user.email,
    name: customer?.full_name || profile?.full_name || user.meta.full_name || user.meta.name || "",
    customer: !!customer,
    mover: profile ? {
      business: profile.business_name || profile.full_name || "",
      listingId: mover?.id || null,
      status: mover?.listed ? "live" : profile.approval_status === "rejected" ? "not_approved" : "in_review",
    } : null,
  }
}

app.get("/api/account", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    return res.json(await accountFor(user))
  } catch (err) {
    console.error("/api/account error:", err)
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." })
  }
})

app.post("/api/account/customer", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: have } = await supabase.from("customers").select("id").eq("email", user.email).maybeSingle()
    if (!have) {
      const { data: profile } = await supabase.from("profiles").select("full_name").eq("email", user.email).maybeSingle()
      const { error } = await supabase.from("customers").insert([{ id: user.id, email: user.email, full_name: profile?.full_name || user.meta.full_name || user.meta.name || "" }])
      if (error) return res.status(400).json({ ok: false, error: "We couldn't turn on moving for this account. Please try again." })
    }
    return res.json(await accountFor(user))
  } catch (err) {
    console.error("/api/account/customer error:", err)
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." })
  }
})

app.post("/api/account/mover", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: existing } = await supabase.from("profiles").select("id").eq("email", user.email).maybeSingle()
    if (existing) return res.json(await accountFor(user))

    const businessName = String(req.body?.businessName || "").trim().slice(0, 120)
    const phoneE164 = String(req.body?.phoneE164 || "").trim()
    const zipCode = String(req.body?.zipCode || "").trim()
    if (!businessName) return res.status(400).json({ ok: false, error: "Add your business name." })
    if (!/^\+1\d{10}$/.test(phoneE164)) return res.status(400).json({ ok: false, error: "Enter a 10-digit US phone number." })
    if (!/^\d{5}$/.test(zipCode)) return res.status(400).json({ ok: false, error: "Enter your 5-digit ZIP code." })

    const { data: customer } = await supabase.from("customers").select("full_name").eq("email", user.email).maybeSingle()
    const fullName = customer?.full_name || user.meta.full_name || user.meta.name || ""
    const { error: upsertErr } = await supabase.from("profiles").upsert({
      id: user.id, email: user.email, full_name: fullName, business_name: businessName, phone_e164: phoneE164, zip: zipCode,
      sms_opt_in: false, plan: "Free", status: "active", approval_status: "pending",
    }, { onConflict: "id" })
    if (upsertErr) return res.status(400).json({ ok: false, error: "We couldn't set up your business. Please try again." })
    const { data: saved } = await supabase.from("profiles").select("*").eq("id", user.id).maybeSingle()
    if (saved) await upsertSupabaseMoverFromProfile(saved).catch((e) => console.error("Movers sync on become-mover failed:", e))

    notifyMoverReview({ email: user.email, businessName, phoneE164, zipCode })
    return res.json(await accountFor(user))
  } catch (err) {
    console.error("/api/account/mover error:", err)
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." })
  }
})

// Deletes the whole account: both sides, the listing and the sign-in.
app.post("/api/account/delete", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data: customer } = await supabase.from("customers").select("id").eq("email", user.email).maybeSingle()
    if (customer) {
      await supabase.from("saved_movers").delete().eq("customer_id", customer.id)
      await supabase.from("customers").delete().eq("id", customer.id)
    }
    // Settings, saved addresses, list choices and phones go with the account. Booking records stay.
    await supabase.from("user_prefs").delete().eq("user_email", user.email)
    await supabase.from("customer_addresses").delete().ilike("user_email", likeExact(user.email))
    await supabase.from("thread_state").delete().eq("user_email", user.email)
    await supabase.from("push_tokens").delete().ilike("user_email", likeExact(user.email))
    const { data: prof } = await supabase.from("profiles").select("id").eq("email", user.email).maybeSingle()
    if (prof?.id) await supabase.from("mover_unavailable").delete().eq("mover_profile_id", prof.id)
    await supabase.from("movers").delete().ilike("email", likeExact(user.email))
    await supabase.from("profiles").delete().eq("email", user.email)
    const { error } = await supabase.auth.admin.deleteUser(user.id)
    if (error) return res.status(500).json({ ok: false, error: "Couldn't delete the account. Email support@packrocket.co." })
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/account/delete error:", err)
    return res.status(500).json({ ok: false, error: "Server error" })
  }
})

// The links in the review email. Approving lists the mover in the app and tells them.
const reviewPage = (title, inner) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:-apple-system,system-ui,sans-serif;max-width:520px;margin:0 auto;padding:28px;color:#10261A"><h2 style="margin-top:0">${esc(title)}</h2>${inner}</body>`
const sigOk = (id, purpose, sig) => { const want = approvalSig(id + ":" + purpose); return !!id && typeof sig === "string" && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) }

// Opening the email link only shows the mover and the buttons.
app.get("/api/admin/mover-review", async (req, res) => {
  try {
    const id = String(req.query.id || "")
    // Links in emails sent before this page existed (…&act=approve) still work: they open this page.
    const old = ["approve", "reject"].includes(req.query.act) && sigOk(id, req.query.act, String(req.query.sig || ""))
    const sig = old ? approvalSig(id + ":review") : String(req.query.sig || "")
    if (!sigOk(id, "review", sig)) return res.status(404).send("Not found")
    const { data: m } = await supabase.from("movers").select("id, name, email, city, state, zip, phone, listed, verified").eq("id", id).maybeSingle()
    if (!m) return res.status(404).send("Not found")
    const btn = (act, label, color) => `<form method="post" style="margin:0 0 10px"><input type="hidden" name="id" value="${esc(m.id)}"><input type="hidden" name="sig" value="${esc(sig)}"><input type="hidden" name="act" value="${act}"><button style="width:100%;padding:14px;border:0;border-radius:12px;font-size:17px;font-weight:700;color:#fff;background:${color}">${esc(label)}</button></form>`
    const state = m.listed ? "Approved and shown to customers" : "Waiting for approval"
    res.set("content-type", "text/html").send(reviewPage(m.name || "Mover", `<p>${esc(m.email)}<br>${esc(m.phone || "")}<br>${esc([m.city, m.state].filter(Boolean).join(", "))} ${esc(m.zip || "")}</p><p><b>${esc(state)}</b>${m.verified ? " · PackRocket verified" : ""}</p>${m.listed ? btn("reject", "Take off PackRocket", "#B3261E") : btn("approve", "Approve and list", "#00853E") + btn("reject", "Don't approve", "#B3261E")}${m.verified ? "" : btn("verify", "Mark as PackRocket verified", "#10261A")}<p style="color:#555;font-size:14px">Verified shows a badge on their card. Use it only after you've checked their business.</p>`))
  } catch (err) { console.error("GET /api/admin/mover-review error:", err); return res.status(500).send("Something went wrong") }
})

// Pressing a button does the change. Only the signed link from PackRocket's email can do this;
// movers can't approve or verify themselves.
app.post("/api/admin/mover-review", express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const id = String(req.body?.id || ""), sig = String(req.body?.sig || ""), act = String(req.body?.act || "")
    if (!sigOk(id, "review", sig) || !["approve", "reject", "verify"].includes(act)) return res.status(404).send("Not found")
    const { data: m } = await supabase.from("movers").select("id, name, email, listed").eq("id", id).maybeSingle()
    if (!m) return res.status(404).send("Not found")
    // Audit trail of every approval decision, in the server logs.
    console.log(`[admin] mover-review act=${act} mover=${m.id} at=${new Date().toISOString()} ip=${req.ip || "?"}`)
    if (act === "verify") {
      await supabase.from("movers").update({ verified: true }).eq("id", id)
      await notifyInApp(m.email, "mover_verified", "You're PackRocket verified", "Your profile now shows the PackRocket verified badge.", "/pro", "mover")
      return res.set("content-type", "text/html").send(reviewPage("Marked as verified", `<p>${esc(m.name)} now shows the PackRocket verified badge.</p>`))
    }
    const approve = act === "approve"
    await supabase.from("movers").update({ listed: approve }).eq("id", id)
    await supabase.from("profiles").update({ approval_status: approve ? "approved" : "rejected" }).ilike("email", likeExact(m.email))
    if (approve && !m.listed) {
      const title = "You're approved!", body = "Your business is now listed on PackRocket. Customers can discover your services and send you moving requests."
      await notifyInApp(m.email, "mover_approved", title, body, "/pro", "mover")
      resend.emails.send({
        from: "PackRocket <noreply@packrocket.co>",
        to: [normalizeEmail(m.email)],
        subject: "You're approved on PackRocket",
        text: `Hi ${m.name},\n\n${title} ${body}\n\nTip: movers with 3 or more real photos get a "real photos" tag on their card.\n\n– PackRocket`,
        html: `<p>Hi ${esc(m.name)},</p><p><b>${title}</b> ${body}</p><p>Tip: movers with 3 or more real photos get a "real photos" tag on their card.</p><p>– PackRocket</p>`,
      }).catch((e) => console.error("Approved email failed:", e?.message))
    }
    return res.set("content-type", "text/html").send(reviewPage(approve ? "Approved" : "Not approved", `<p>${esc(m.name)} ${approve ? "is now listed. They got an email and a message in the app." : "is not shown to customers."}</p>`))
  } catch (err) { console.error("POST /api/admin/mover-review error:", err); return res.status(500).send("Something went wrong") }
})

// A person's in-app messages, newest first.
app.get("/api/notifications", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data } = await supabase.from("notifications").select("id, kind, title, body, read_at, created_at").ilike("user_email", likeExact(user.email)).order("created_at", { ascending: false }).limit(30)
    return res.json({ ok: true, notifications: data || [] })
  } catch (err) { console.error("/api/notifications error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.post("/api/notifications/read", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, 50)
    if (ids.length) await supabase.from("notifications").update({ read_at: new Date().toISOString() }).ilike("user_email", likeExact(user.email)).in("id", ids).is("read_at", null)
    return res.json({ ok: true })
  } catch (err) { console.error("/api/notifications/read error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Report a mover, a message, a review or a customer. Apple requires a way to do this.
app.post("/api/reports", async (req, res) => {
  try {
    const user = await signedInUser(req)
    const kind = String(req.body?.kind || "")
    const targetId = String(req.body?.targetId || "").slice(0, 120)
    const reason = String(req.body?.reason || "").trim().slice(0, 80)
    const details = String(req.body?.details || "").trim().slice(0, 1000)
    if (!["mover", "message", "review", "customer"].includes(kind) || !targetId || !reason) return res.status(400).json({ ok: false, error: "Pick a reason for the report." })
    const { error } = await supabase.from("reports").insert([{ reporter_email: user?.email || null, kind, target_id: targetId, reason, details: details || null }])
    if (error) return res.status(400).json({ ok: false, error: "We couldn't send that report. Please try again." })
    resend.emails.send({
      from: "PackRocket <noreply@packrocket.co>",
      to: [ADMIN_TO()],
      subject: `Report: ${kind} (${reason})`,
      text: `Kind: ${kind}\nTarget: ${targetId}\nReason: ${reason}\nFrom: ${user?.email || "not signed in"}\n\n${details}`,
    }).catch((e) => console.error("Report email failed:", e?.message))
    return res.json({ ok: true })
  } catch (err) {
    console.error("/api/reports error:", err)
    return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." })
  }
})

/* ==========================================================================
   Conversations list, archive/remove, settings, saved addresses, mover calendar and
   performance. Every route works only on the signed-in account's own records.
   ========================================================================== */
const ctToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date())
async function signedRole(req, res) {
  const user = await signedInUser(req)
  if (!user) { res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." }); return null }
  const role = String(req.query.role || req.body?.role || "customer") === "mover" ? "mover" : "customer"
  let profileId = null
  if (role === "mover") {
    const { data: prof } = await supabase.from("profiles").select("id").eq("email", user.email).maybeSingle()
    if (!prof?.id) { res.status(403).json({ ok: false, error: "This account isn't a mover account." }); return null }
    profileId = prof.id
  }
  return { user, role, profileId }
}

// The signed-in account's conversations, newest first, with what this account archived or removed.
app.get("/api/threads", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    const q = supabase.from("leads").select("id, mover_id, status, customer_name, move_date, created_at, connected_at")
    const { data: leads } = await (me.role === "mover" ? q.eq("mover_id", me.profileId) : q.ilike("customer_email", likeExact(me.user.email))).limit(500)
    const ids = (leads || []).map((l) => l.id)
    if (!ids.length) return res.json({ ok: true, threads: [] })
    const [{ data: msgs }, { data: states }] = await Promise.all([
      supabase.from("lead_messages").select("lead_id, sender_type, body, created_at, read_at").in("lead_id", ids).order("created_at", { ascending: true }),
      supabase.from("thread_state").select("lead_id, archived_at, hidden_at").in("lead_id", ids).eq("user_email", me.user.email),
    ])
    const other = me.role === "mover" ? "customer" : "mover"
    const byLead = {}
    for (const m of msgs || []) {
      const t = (byLead[m.lead_id] ||= { last: null, unread: 0 })
      t.last = m
      if (m.sender_type === other && !m.read_at) t.unread++
    }
    // Mover names and trucks, for the customer's list.
    const moverIds = [...new Set((leads || []).map((l) => l.mover_id).filter(Boolean))]
    const names = {}
    if (me.role === "customer" && moverIds.length) {
      const { data: profs } = await supabase.from("profiles").select("id, email, business_name, full_name, logo_url").in("id", moverIds)
      const emails = (profs || []).map((p) => p.email).filter(Boolean)
      const { data: ms } = emails.length ? await supabase.from("movers").select("id, email, name, truck_color, truck_font, truck_line1, truck_line2").in("email", emails) : { data: [] }
      for (const p of profs || []) {
        const m = (ms || []).find((x) => normalizeEmail(x.email) === normalizeEmail(p.email))
        names[p.id] = { name: p.business_name || m?.name || p.full_name || "Your mover", listingId: m?.id || null, truckColor: m?.truck_color || "", truckFont: m?.truck_font || "", truckLine1: m?.truck_line1 || "", truckLine2: m?.truck_line2 || "", moverLogo: p.logo_url || "" }
      }
    }
    const threads = (leads || [])
      // A chat exists once the customer connects (or the move is booked), and stays (read-only) after it's
      // cancelled or done. Without the connect fee, an open request shows once someone has written.
      .filter((l) => isConnected(l) || (!feeRequired() && ["sent", "offered"].includes(l.status) && byLead[l.id]?.last) || (["cancelled", "declined"].includes(l.status) && byLead[l.id]?.last))
      .map((l) => {
        const st = (states || []).find((x) => x.lead_id === l.id), last = byLead[l.id]?.last
        // Removed stays removed unless a newer message comes in.
        const hidden = !!st?.hidden_at && !(last && last.created_at > st.hidden_at)
        const n = names[l.mover_id] || {}
        return {
          id: l.id, status: l.status, moveDate: l.move_date, closed: ["cancelled", "declined"].includes(l.status),
          name: me.role === "mover" ? l.customer_name : n.name || "Your mover",
          listingId: n.listingId || null, truckColor: n.truckColor || "", truckFont: n.truckFont || "", truckLine1: n.truckLine1 || "", truckLine2: n.truckLine2 || "", moverLogo: n.moverLogo || "",
          lastMessage: last ? { body: last.body, senderType: last.sender_type, createdAt: last.created_at } : null,
          unreadCount: byLead[l.id]?.unread || 0, archived: !!st?.archived_at, hidden,
          sortAt: last?.created_at || l.created_at,
        }
      })
      .filter((t) => !t.hidden)
      .sort((a, b) => String(b.sortAt).localeCompare(String(a.sortAt)))
    return res.json({ ok: true, threads })
  } catch (err) { console.error("/api/threads error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Archive, unarchive or remove a conversation from your own list. Nobody's messages are deleted.
app.post("/api/threads/:id/state", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const ctx = await loadLeadWithContacts(req.params.id)
    if (!ctx) return res.status(404).json({ ok: false, error: "Conversation not found" })
    const isMover = ctx.moverEmail && normalizeEmail(ctx.moverEmail) === user.email
    const isCustomer = ctx.lead.customer_email && normalizeEmail(ctx.lead.customer_email) === user.email
    if (!isMover && !isCustomer) return res.status(403).json({ ok: false, error: "This conversation belongs to a different account." })
    const action = String(req.body?.action || ""), now = new Date().toISOString()
    const patch = action === "archive" ? { archived_at: now } : action === "unarchive" ? { archived_at: null, hidden_at: null } : action === "remove" ? { hidden_at: now } : action === "remove_history" ? { history_hidden_at: now } : null
    if (!patch) return res.status(400).json({ ok: false, error: "Unknown action" })
    // Only finished, declined or cancelled moves can come off a history. Active ones are cancelled first.
    if (action === "remove_history") {
      const st = ctx.lead.status, past = ctx.lead.move_date && ctx.lead.move_date < ctToday()
      if (!(["cancelled", "declined", "completed"].includes(st) || (st === "booked" && past))) {
        return res.status(409).json({ ok: false, code: "STILL_ACTIVE", error: "This move is still active. Cancel it first, or wait until the move is done." })
      }
    }
    await supabase.from("thread_state").upsert({ lead_id: ctx.lead.id, user_email: user.email, ...patch, updated_at: now }, { onConflict: "lead_id,user_email" })
    // Archiving or removing counts as having seen it, so the badge clears.
    if (action !== "unarchive") await supabase.from("lead_messages").update({ read_at: now }).eq("lead_id", ctx.lead.id).eq("sender_type", isMover ? "customer" : "mover").is("read_at", null)
    return res.json({ ok: true })
  } catch (err) { console.error("/api/threads/:id/state error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Your name and phone. A customer's go on their customer record; a mover's on their account and listing.
app.get("/api/account/profile", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    if (me.role === "mover") {
      const { data: p } = await supabase.from("profiles").select("full_name, phone_e164, business_name, approval_status").eq("id", me.profileId).maybeSingle()
      const { data: m } = await supabase.from("movers").select("id, listed, verified").ilike("email", likeExact(me.user.email)).maybeSingle()
      return res.json({ ok: true, email: me.user.email, name: p?.full_name || "", phone: p?.phone_e164 || "", business: p?.business_name || "", status: m?.listed ? "live" : p?.approval_status === "rejected" ? "not_approved" : "in_review", verified: !!m?.verified })
    }
    const { data: c } = await supabase.from("customers").select("full_name, phone").eq("email", me.user.email).maybeSingle()
    return res.json({ ok: true, email: me.user.email, name: c?.full_name || "", phone: c?.phone || "" })
  } catch (err) { console.error("/api/account/profile error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.put("/api/account/profile", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    const b = req.body || {}, has = (k) => Object.prototype.hasOwnProperty.call(b, k)
    const name = String(b.name || "").trim().slice(0, 80), phone = String(b.phone || "").replace(/[^\d+]/g, "").slice(0, 16), business = String(b.business || "").trim().slice(0, 80)
    if (has("name") && name.length < 2) return res.status(400).json({ ok: false, error: "Add your name." })
    if (has("phone") && phone && !/^\+1\d{10}$/.test(phone)) return res.status(400).json({ ok: false, error: "Add a 10-digit phone number." })
    if (has("business") && me.role !== "mover") return res.status(403).json({ ok: false, error: "Only mover accounts have a business name." })
    if (has("business") && business.length < 2) return res.status(400).json({ ok: false, error: "Add your business name." })
    if (me.role === "mover") {
      const p = {}
      if (has("name")) p.full_name = name
      if (has("phone")) p.phone_e164 = phone || null
      if (has("business")) p.business_name = business
      if (Object.keys(p).length) await supabase.from("profiles").update(p).eq("id", me.profileId)
      const m = {}
      if (has("phone") && phone) m.phone = phone
      if (has("business")) m.name = business
      if (Object.keys(m).length) await supabase.from("movers").update(m).ilike("email", likeExact(me.user.email))
    } else {
      const c = { updated_at: new Date().toISOString() }
      if (has("name")) c.full_name = name
      if (has("phone")) c.phone = phone || null
      const { data: hasRow } = await supabase.from("customers").select("id").eq("email", me.user.email).maybeSingle()
      if (hasRow) await supabase.from("customers").update(c).eq("email", me.user.email)
      else await supabase.from("customers").insert([{ id: me.user.id, email: me.user.email, full_name: c.full_name || "", phone: c.phone || null }])
    }
    return res.json({ ok: true })
  } catch (err) { console.error("/api/account/profile PUT error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

app.post("/api/legal/accept", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    const version = String(req.body?.version || "").slice(0, 20)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) return res.status(400).json({ ok: false, error: "Unknown version" })
    await supabase.from("legal_acceptance").upsert({ user_email: me.user.email, role: me.role, version }, { onConflict: "user_email,role,version", ignoreDuplicates: true })
    return res.json({ ok: true })
  } catch (err) { console.error("/api/legal/accept error:", err?.message); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// Notification and messaging settings for this account, on this side.
app.get("/api/prefs", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    prefsCache.delete(`${me.user.email}|${me.role}`)
    return res.json({ ok: true, prefs: await getPrefs(me.user.email, me.role), required: { email: REQUIRED_EMAIL } })
  } catch (err) { console.error("/api/prefs error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.put("/api/prefs", async (req, res) => {
  try {
    const me = await signedRole(req, res)
    if (!me) return
    const prefs = cleanPrefs(req.body?.prefs)
    const { error } = await supabase.from("user_prefs").upsert({ user_email: me.user.email, role: me.role, prefs, updated_at: new Date().toISOString() }, { onConflict: "user_email,role" })
    if (error) return res.status(500).json({ ok: false, error: "Couldn't save your settings. Please try again." })
    prefsCache.delete(`${me.user.email}|${me.role}`)
    return res.json({ ok: true, prefs })
  } catch (err) { console.error("/api/prefs PUT error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

// A customer's saved addresses.
app.get("/api/addresses", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const { data } = await supabase.from("customer_addresses").select("id, label, address, created_at").ilike("user_email", likeExact(user.email)).order("created_at", { ascending: true })
    return res.json({ ok: true, addresses: data || [] })
  } catch (err) { console.error("/api/addresses error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.post("/api/addresses", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    const address = String(req.body?.address || "").trim().slice(0, 200), label = String(req.body?.label || "").trim().slice(0, 40)
    if (address.length < 5) return res.status(400).json({ ok: false, error: "Type the full address." })
    const { count } = await supabase.from("customer_addresses").select("id", { count: "exact", head: true }).ilike("user_email", likeExact(user.email))
    if ((count || 0) >= 20) return res.status(400).json({ ok: false, error: "You can save up to 20 addresses." })
    const { data, error } = await supabase.from("customer_addresses").insert([{ user_email: user.email, label, address }]).select("id, label, address, created_at").single()
    if (error) return res.status(500).json({ ok: false, error: "Couldn't save the address." })
    return res.json({ ok: true, address: data })
  } catch (err) { console.error("/api/addresses POST error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.delete("/api/addresses/:id", async (req, res) => {
  try {
    const user = await signedInUser(req)
    if (!user) return res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in again." })
    await supabase.from("customer_addresses").delete().eq("id", String(req.params.id)).ilike("user_email", likeExact(user.email))
    return res.json({ ok: true })
  } catch (err) { console.error("/api/addresses DELETE error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

/* ---------- Availability ----------
   A day is closed for a mover when they marked it unavailable, or when they already have as many
   paid bookings that day as their crews can run. */
async function closedDays(profileId, from, to) {
  const [{ data: m }, { data: off }, { data: booked }] = await Promise.all([
    supabase.from("profiles").select("email").eq("id", profileId).maybeSingle().then(async (r) => r.data?.email ? supabase.from("movers").select("crew_capacity").ilike("email", likeExact(r.data.email)).maybeSingle() : { data: null }),
    supabase.from("mover_unavailable").select("day").eq("mover_profile_id", profileId).gte("day", from).lte("day", to),
    supabase.from("leads").select("move_date").eq("mover_id", profileId).eq("status", "booked").gte("move_date", from).lte("move_date", to),
  ])
  const cap = Math.max(1, Number(m?.crew_capacity) || 1), per = {}
  for (const b of booked || []) per[b.move_date] = (per[b.move_date] || 0) + 1
  return { capacity: cap, off: (off || []).map((d) => d.day), full: Object.keys(per).filter((d) => per[d] >= cap) }
}
const addDays = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
async function profileForListing(listingId) {
  const { data: m } = await supabase.from("movers").select("email").eq("id", listingId).maybeSingle()
  if (!m?.email) return null
  const { data: p } = await supabase.from("profiles").select("id").eq("email", normalizeEmail(m.email)).maybeSingle()
  return p?.id || null
}
// Public: which days a mover can't take, for the date picker. Dates only, nothing about customers.
app.get("/api/movers/:id/closed-days", async (req, res) => {
  try {
    const pid = await profileForListing(String(req.params.id))
    if (!pid) return res.json({ ok: true, closed: [] })
    const from = ctToday(), to = addDays(from, 120), c = await closedDays(pid, from, to)
    return res.json({ ok: true, closed: [...new Set([...c.off, ...c.full])].sort() })
  } catch (err) { console.error("/api/movers/:id/closed-days error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
// The mover's own calendar settings.
app.get("/api/mover/availability", async (req, res) => {
  try {
    const me = await signedRole({ ...req, query: { ...req.query, role: "mover" }, headers: req.headers }, res)
    if (!me) return
    const from = addDays(ctToday(), -400), to = addDays(ctToday(), 400), c = await closedDays(me.profileId, from, to)
    return res.json({ ok: true, capacity: c.capacity, unavailable: c.off, full: c.full })
  } catch (err) { console.error("/api/mover/availability error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.post("/api/mover/availability", async (req, res) => {
  try {
    const me = await signedRole({ ...req, query: { role: "mover" }, headers: req.headers, body: req.body }, res)
    if (!me) return
    const day = String(req.body?.day || ""), off = !!req.body?.off
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ ok: false, error: "Pick a day." })
    if (off) await supabase.from("mover_unavailable").upsert({ mover_profile_id: me.profileId, day }, { onConflict: "mover_profile_id,day" })
    else await supabase.from("mover_unavailable").delete().eq("mover_profile_id", me.profileId).eq("day", day)
    return res.json({ ok: true })
  } catch (err) { console.error("/api/mover/availability POST error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})
app.put("/api/mover/capacity", async (req, res) => {
  try {
    const me = await signedRole({ ...req, query: { role: "mover" }, headers: req.headers, body: req.body }, res)
    if (!me) return
    const n = Math.round(Number(req.body?.capacity))
    if (!(n >= 1 && n <= 20)) return res.status(400).json({ ok: false, error: "Pick between 1 and 20 moves a day." })
    const { error } = await supabase.from("movers").update({ crew_capacity: n }).ilike("email", likeExact(me.user.email))
    if (error) return res.status(500).json({ ok: false, error: "Couldn't save. Please try again." })
    return res.json({ ok: true, capacity: n })
  } catch (err) { console.error("/api/mover/capacity error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

/* ---------- Mover performance ----------
   Only real numbers from this mover's requests and reviews. "Completed" means a paid booking whose
   move day has passed. Prices are what was agreed in the offer, not money PackRocket collected. */
app.get("/api/mover/stats", async (req, res) => {
  try {
    const me = await signedRole({ ...req, query: { role: "mover" }, headers: req.headers }, res)
    if (!me) return
    const range = String(req.query.range || "all"), today = ctToday()
    const monthStart = today.slice(0, 8) + "01"
    const lastMonthStart = addDays(monthStart, -1).slice(0, 8) + "01"
    const [from, to] = range === "month" ? [monthStart, "9999"] : range === "last_month" ? [lastMonthStart, monthStart] : range === "90d" ? [addDays(today, -90), "9999"] : ["0000", "9999"]
    const { data: all } = await supabase.from("leads").select("id, status, move_date, created_at, offered_at, decided_at, offer_total").eq("mover_id", me.profileId).limit(5000)
    const inRange = (all || []).filter((l) => { const d = String(l.created_at).slice(0, 10); return d >= from && d < to })
    const done = (l) => (l.status === "booked" || l.status === "completed") && l.move_date && l.move_date < today
    const booked = inRange.filter((l) => l.status === "booked" || l.status === "completed")
    const answered = inRange.filter((l) => l.offered_at || (l.status === "declined" && l.decided_at))
    const respMins = answered.map((l) => (new Date(l.offered_at || l.decided_at) - new Date(l.created_at)) / 60000).filter((x) => x >= 0)
    const completed = inRange.filter(done)
    const { data: m } = await supabase.from("movers").select("id").ilike("email", likeExact(me.user.email)).maybeSingle()
    const { data: revs } = m?.id ? await supabase.from("reviews").select("rating, created_at").eq("mover_id", m.id) : { data: [] }
    const revIn = (revs || []).filter((r) => { const d = String(r.created_at).slice(0, 10); return d >= from && d < to })
    // Completed moves per month for the last 6 months, by move day.
    const months = []
    for (let i = 5; i >= 0; i--) { const d = new Date(today + "T12:00:00Z"); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)) }
    const monthly = months.map((mo) => ({
      month: mo,
      completed: (all || []).filter((l) => done(l) && l.move_date.slice(0, 7) === mo).length,
      requests: (all || []).filter((l) => String(l.created_at).slice(0, 7) === mo).length,
      booked: (all || []).filter((l) => (l.status === "booked" || l.status === "completed") && String(l.created_at).slice(0, 7) === mo).length,
    }))
    return res.json({
      ok: true, range,
      requests: inRange.length,
      booked: booked.length,
      upcoming: (all || []).filter((l) => l.status === "booked" && l.move_date >= today).length,
      completed: completed.length,
      cancelled: inRange.filter((l) => l.status === "cancelled").length,
      declined: inRange.filter((l) => l.status === "declined").length,
      open: inRange.filter((l) => l.status === "sent" || l.status === "offered").length,
      conversion: inRange.length ? booked.length / inRange.length : null,
      responseMinutes: respMins.length ? respMins.reduce((a, b) => a + b, 0) / respMins.length : null,
      rating: revIn.length ? revIn.reduce((a, r) => a + r.rating, 0) / revIn.length : null,
      reviews: revIn.length,
      agreedValue: completed.reduce((a, l) => a + (Number(l.offer_total) || 0), 0),
      monthly,
    })
  } catch (err) { console.error("/api/mover/stats error:", err); return res.status(500).json({ ok: false, error: "Server error" }) }
})

app.listen(PORT, () => {
  console.log(`✅ PackRocket API running on :${PORT}`)
})