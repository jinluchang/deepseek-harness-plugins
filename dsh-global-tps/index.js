/**
 * Host half of dsh-global-tps.
 *
 * Observes the process-wide `llm/stream` waterfall (every model call of every
 * in-process Session, including subagent children) and serves global token
 * rates for three DISJOINT provider buckets — output, uncached input, and
 * cache-read input — over 10 windows: 3 s, 10 s, 1 min, 10 min, 1 h, 8 h,
 * 1 day, 7 days, 30 days, and 1 year. Every window is always computed and
 * persisted; the display toggles only filter the browser's rows.
 *
 * Output is shaped live from streamed deltas and then rescaled to the exact
 * provider-reported `TokenUsage.outputTokens`, so totals stay exact while the
 * shape stays smooth. Input and cache-read are request-side lumps that the
 * provider reports only at settlement; they are attributed to the moment the
 * request was dispatched, which is when those prompt tokens were consumed.
 *
 * Read-only: request options are never mutated and every chunk is re-emitted
 * unmodified.
 */

import { createRequire } from 'node:module'
import {
  copyFileSync, existsSync, mkdirSync, promises as fsp, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

/** Route the Client half polls. */
const STATE_PATH = '/dsh-global-tps/state.json'

/**
 * Five rings at increasing resolutions keep the ten windows at minimum memory.
 * Each ring serves the two windows nearest its span:
 *
 * - fine:       80 x 125 ms = 10 s   -> s3, s10
 * - second:    600 x 1 s    = 10 min -> m1, m10
 * - minute:    480 x 1 min  = 8 h    -> h1, h8
 * - tenMinute: 1008 x 10 min = 7 d   -> d1, d7
 * - sixHour:   1460 x 6 h   = 365 d  -> d30, y1
 *
 * Wider rings use coarser slots so no window needs more than 1460 slots in
 * memory, while every window boundary is still resolved within one slot.
 */
const FINE_WIDTH_MS = 125
const FINE_SLOTS = 80
const SECOND_WIDTH_MS = 1_000
const SECOND_SLOTS = 600
const MINUTE_WIDTH_MS = 60_000
const MINUTE_SLOTS = 480
const TEN_MINUTE_WIDTH_MS = 600_000
const TEN_MINUTE_SLOTS = 1_008
const SIX_HOUR_WIDTH_MS = 21_600_000
const SIX_HOUR_SLOTS = 1_460

/** Window widths in seconds, ascending. */
const S3_SECONDS = 3
const S10_SECONDS = 10
const M1_SECONDS = 60
const M10_SECONDS = 600
const H1_SECONDS = 3_600
const H8_SECONDS = 28_800
const D1_SECONDS = 86_400
const D7_SECONDS = 604_800
const D30_SECONDS = 2_592_000
/** One year is defined as 365 days, matching the six-hour ring's 1460 slots. */
const Y1_SECONDS = 31_536_000

/** Characters per estimated output token; used only to shape the live curve. */
const CHARS_PER_TOKEN = 4

/** Ring categories, in snapshot order. */
const CATEGORIES = ['output', 'input', 'cacheRead']

/** Window keys in ascending order, and how many slots each ring needs per window. */
const FINE_WINDOW_KEYS = ['s3', 's10']
const SECOND_WINDOW_KEYS = ['m1', 'm10']
const MINUTE_WINDOW_KEYS = ['h1', 'h8']
const TEN_MINUTE_WINDOW_KEYS = ['d1', 'd7']
const SIX_HOUR_WINDOW_KEYS = ['d30', 'y1']

/** Trailing slot counts that close each window in its ring. */
const S3_SLOTS = 24
const S10_SLOTS = 80
const M1_SLOTS = 60
const M10_SLOTS = 600
const H1_SLOTS = 60
const H8_SLOTS = 480
const D1_SLOTS = 144
const D7_SLOTS = 1_008
const D30_SLOTS = 120
const Y1_SLOTS = 1_460

/** Persisted rate history format version. */
const PERSIST_VERSION = 2
/** Rings serialized in a v2 payload, keyed by the resolution they store. */
const RING_PERSIST_KEYS = ['fine', 'seconds', 'minutes', 'tenMinutes', 'sixHours']
/** How often a dirty rate history is flushed while the Host is running. */
const FLUSH_INTERVAL_MS = 60_000
/** File name under the per-profile data directory. */
const RATE_FILE = 'rates.json.gz'

/** Wall clock at module evaluation; no window ever divides by more uptime. */
const MODULE_STARTED_AT = Date.now()

export const inject = ['sessions', 'webServer']

/**
 * Bundle row id; the profile patch row, the settings namespace the placement
 * cell edits, and the client locale namespace all share it.
 */
export const name = 'global-tps'

/**
 * Resolve the config-schema library (`@deepseek-ai/schemastery`) without a
 * bundle-local `node_modules`, using the same anchors as `dsh-compaction-tuner`
 * (`index.js:91-111`):
 *
 * 1. the plugin's own location, for an install that did fetch dependencies;
 * 2. the running process entry (`process.argv[1]`), which is inside the harness;
 * 3. `$DSH_HARNESS_CHECKOUT` (the offline suites) through the pnpm workspace's
 *    hoisted store.
 *
 * A bare standard-schema object would not do: the loader only treats a config
 * change as volatile-only when `schema['~standard'].vendor === 'schemastery'`
 * and it can read `meta`/`type`/`dict`, and the settings service needs
 * `toJSON()` plus those fields to describe the namespace. The bundle ships no
 * `node_modules`, and the Host that loads it always has the library in its own
 * resolution graph, so resolve from the Host — offline, and stable across
 * restarts.
 *
 * @returns {object|undefined} the library, or `undefined` when no anchor
 *   resolves it. `Config` is then undefined: the loader skips validation, the
 *   settings cell reports the namespace as unavailable, and the sidebar keeps
 *   its shipped placement defaults.
 */
function resolveSchemaLibrary() {
  const anchors = [import.meta.url, process.argv[1]]
  const checkout = process.env.DSH_HARNESS_CHECKOUT
  if (typeof checkout === 'string' && checkout.length > 0) {
    anchors.push(join(checkout, 'node_modules', '.pnpm', 'node_modules', '__dsh_plugin_anchor__.js'))
  }
  for (const anchor of anchors) {
    if (typeof anchor !== 'string' || anchor.length === 0) continue
    try {
      const loaded = createRequire(anchor)('@deepseek-ai/schemastery')
      if (typeof loaded?.object === 'function') return loaded
      if (typeof loaded?.default?.object === 'function') return loaded.default
    } catch {
      // The next anchor may be the one inside the Host installation.
    }
  }
  return undefined
}

/** Schema library `Config` is built from; `undefined` when unresolved. */
export const schemaLibrary = resolveSchemaLibrary()

/** The resolved library, or `undefined`: the sidebar still runs without it. */
const z = schemaLibrary

/**
 * The display-only period toggles, in the UI's ascending order. The Host stores
 * them as volatile row config so a save reaches the browser live, but the Host
 * never reads them: every ring is always written, computed, and persisted.
 */
const DISPLAY_FIELDS = [
  'showS3', 'showS10', 'showM1', 'showM10', 'showH1',
  'showH8', 'showD1', 'showD7', 'showD30', 'showY1',
]

/**
 * The sidebar-placement and period-display surface this plugin owns, declared
 * ONCE for the Host.
 *
 * Every field is `.volatile()`: a settings edit commits straight into the
 * running row and reaches the browser's synced config reference, which is what
 * re-registers the footer entry or repaints the period rows without a Host
 * restart. Non-volatile values would make the loader remount the row — and
 * remounting the Host half resets the in-memory TPS rings — so volatility is
 * load-bearing here, not cosmetic.
 *
 * `ownRow` defaults to `true`: the block takes a full-width first line of the
 * shared footer action row, which wraps it above the cost meter's card.
 * `footerOrder` only orders whole registrations (lower = earlier; the cost
 * meter registers `0`, so `-10` already precedes it); it cannot split another
 * plugin's card, which is why the two controls are separate.
 *
 * Each `show*` flag defaults to `true` and only filters the browser's period
 * rows; it never changes what the Host computes or persists.
 */
export const Config = z === undefined ? undefined : z.object({
  ownRow: z.boolean().default(true).volatile(),
  footerOrder: z.number().step(1).min(-9999).max(9999).default(-10).volatile(),
  ...Object.fromEntries(DISPLAY_FIELDS.map(field => [field, z.boolean().default(true).volatile()])),
})

/**
 * Log a warning without assuming the context carries a logger.
 * @param ctx - the plugin context.
 * @param message - the warning.
 */
function warn(ctx, message) {
  const logger = ctx.get?.('logger') ?? ctx.logger
  if (logger !== undefined && typeof logger.warn === 'function') logger.warn(message)
}

/**
 * Message of a thrown value without assuming it is an `Error`.
 * @param {unknown} error - the thrown value.
 * @returns {string} its message or its string form.
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve the directory that holds this profile's rate-history file.
 *
 * The launcher-provided `profileContext.dir` is the active profile directory
 * (`<DSH home>/profiles/<profile>`), so the data lives beside that profile's
 * patch and settings rather than in a global location. `DSH_GLOBAL_TPS_DATA_DIR`
 * overrides it wholesale: the offline suite and an isolated deployment can point
 * persistence at a throwaway directory. Anything else is resolved to
 * `undefined`, which disables persistence (reported in `coverage.persistence`).
 * @param ctx - the Host plugin context.
 * @param env - environment to read; injectable for tests.
 * @returns the absolute data directory, or `undefined` when unavailable.
 */
export function resolveDataDirectory(ctx, env = process.env) {
  const override = env.DSH_GLOBAL_TPS_DATA_DIR
  if (typeof override === 'string' && override.length > 0) return override
  let profile
  try {
    profile = typeof ctx?.get === 'function' ? ctx.get('profileContext') : ctx?.profileContext
  } catch {
    // A composition without the launcher's profile services has no writable
    // per-profile location; persistence degrades to unavailable.
    profile = undefined
  }
  if (profile !== null && profile !== undefined
    && typeof profile.dir === 'string' && profile.dir.length > 0) {
    return join(profile.dir, 'data', 'dsh-global-tps')
  }
  return undefined
}

/**
 * One persisted bucket, or `undefined` when the entry is malformed. A bucket is
 * `[epochSlot, output, input, cacheRead]`; counts may be fractional (shaped
 * output) and are kept verbatim.
 * @param entry - one sparse entry from the file.
 * @returns `{ slot, values }` or `undefined`.
 */
function persistedBucket(entry) {
  if (!Array.isArray(entry) || entry.length !== 4) return undefined
  const [slot, output, input, cacheRead] = entry
  if (!Number.isInteger(slot) || slot < 0) return undefined
  for (const value of [output, input, cacheRead]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  }
  return { slot, values: { output, input, cacheRead } }
}

/**
 * Decode one gzipped rate-history file. Any malformed envelope, unknown version,
 * or unusable timestamp makes the whole file invalid; malformed bucket rows are
 * skipped individually so one bad row cannot discard the rest of the history.
 *
 * v1 (the pre-multi-ring format) is still accepted so an upgrade keeps the old
 * 1 s/1 min history; `restore` maps it onto the new rings. Everything new is
 * written as v2.
 * @param buffer - raw file bytes.
 * @returns the parsed payload, or `undefined` when the file is unusable.
 */
function decodeRateFile(buffer) {
  let payload
  try {
    payload = JSON.parse(gunzipSync(buffer).toString('utf8'))
  } catch {
    return undefined
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  if (!Number.isFinite(payload.savedAt) || !Number.isFinite(payload.observationStartedAt)) return undefined
  if (payload.v === 1) {
    if (!Array.isArray(payload.seconds) || !Array.isArray(payload.minutes)) return undefined
    return payload
  }
  if (payload.v !== PERSIST_VERSION) return undefined
  if (payload.rings === null || typeof payload.rings !== 'object' || Array.isArray(payload.rings)) return undefined
  for (const key of RING_PERSIST_KEYS) {
    if (!Array.isArray(payload.rings[key])) return undefined
  }
  return payload
}

/** Absolute slot index containing one wall-clock instant. */
function slotOf(atMs, widthMs) {
  return Math.floor(atMs / widthMs)
}

/** Wrap an absolute slot index into a ring position, including for negatives. */
function mod(value, slots) {
  return ((value % slots) + slots) % slots
}

/** Three parallel Float64 arrays, one value per category per slot. */
function createRing(widthMs, slots) {
  return {
    widthMs,
    slots,
    /** Highest slot index the ring has advanced to; -1 before any write. */
    cursor: -1,
    output: new Float64Array(slots),
    input: new Float64Array(slots),
    cacheRead: new Float64Array(slots),
  }
}

/**
 * Move the ring forward to `absSlot`, zeroing every slot it passes over. That
 * zeroing is the whole pruning strategy: a slot is cleared exactly once, when
 * its second (or 125 ms) elapses, so no scan or splice is ever needed.
 * @param ring - ring to advance.
 * @param absSlot - target absolute slot, never behind the cursor in a write path.
 */
function advanceTo(ring, absSlot) {
  if (ring.cursor === -1) {
    ring.cursor = absSlot
    return
  }
  const from = ring.cursor + 1
  if (absSlot < from) return
  // A gap at least as wide as the ring leaves nothing to preserve.
  if (absSlot - from + 1 >= ring.slots) {
    ring.output.fill(0)
    ring.input.fill(0)
    ring.cacheRead.fill(0)
    ring.cursor = absSlot
    return
  }
  for (let slot = from; slot <= absSlot; slot += 1) {
    const index = mod(slot, ring.slots)
    ring.output[index] = 0
    ring.input[index] = 0
    ring.cacheRead[index] = 0
  }
  ring.cursor = absSlot
}

/**
 * Add `amount` to one category of the slot containing `absSlot`.
 *
 * A past slot is writable while it is still live — settlement rescales output
 * slots that were filled during the stream, and input is booked at dispatch
 * time. The ring is brought up to the wall clock first: the cursor alone is not
 * evidence that a slot is still live, because with no traffic and no client
 * polling it would stay parked in the past and let a settlement write into a
 * slot that the next read silently wipes. A slot older than one revolution has
 * already been zeroed, so its history is gone and the write is dropped.
 * @returns whether the write landed.
 */
function addAt(ring, absSlot, target, amount) {
  if (!Number.isFinite(amount) || amount === 0) return false
  const nowSlot = slotOf(Date.now(), ring.widthMs)
  if (ring.cursor === -1 || nowSlot > ring.cursor) advanceTo(ring, nowSlot)
  if (ring.cursor - absSlot >= ring.slots) return false
  target[mod(absSlot, ring.slots)] += amount
  return true
}

/**
 * Drop per-stream touch records whose slot has already been overwritten. They
 * can no longer be rescaled, and keeping them would grow the record without
 * bound on a stream longer than one ring revolution.
 */
function pruneTouched(touched, ring) {
  if (touched.size <= ring.slots * 2) return
  for (const slot of touched.keys()) {
    if (ring.cursor - slot >= ring.slots) touched.delete(slot)
  }
}

/**
 * One backward pass over a ring, capturing every requested trailing window in a
 * single sweep. `marks` are slot counts ascending; `keys` names the window each
 * mark closes. A process younger than a window keeps the running totals, so a
 * fresh Host reports the whole history instead of zero.
 * @param ring - ring to sum.
 * @param marks - trailing slot counts, ascending.
 * @param keys - window keys matching `marks`.
 * @returns per-category window sums, in tokens.
 */
function sumTrailing(ring, marks, keys) {
  const running = { output: 0, input: 0, cacheRead: 0 }
  const windows = { output: {}, input: {}, cacheRead: {} }
  for (const category of CATEGORIES) {
    for (const key of keys) windows[category][key] = 0
  }
  let mark = 0
  for (let taken = 1, slot = ring.cursor; slot >= 0; taken += 1, slot -= 1) {
    const index = mod(slot, ring.slots)
    running.output += ring.output[index]
    running.input += ring.input[index]
    running.cacheRead += ring.cacheRead[index]
    while (mark < marks.length && marks[mark] === taken) {
      for (const category of CATEGORIES) windows[category][keys[mark]] = running[category]
      mark += 1
    }
    if (mark >= marks.length) break
  }
  // Fewer live slots than the widest window: every remaining window is all
  // the history there is.
  while (mark < marks.length) {
    for (const category of CATEGORIES) windows[category][keys[mark]] = running[category]
    mark += 1
  }
  return windows
}

/** Sum one ring's two trailing windows in one backward sweep each. */
function sumFine(ring) {
  return sumTrailing(ring, [S3_SLOTS, S10_SLOTS], FINE_WINDOW_KEYS)
}

function sumSecond(ring) {
  return sumTrailing(ring, [M1_SLOTS, M10_SLOTS], SECOND_WINDOW_KEYS)
}

function sumMinute(ring) {
  return sumTrailing(ring, [H1_SLOTS, H8_SLOTS], MINUTE_WINDOW_KEYS)
}

function sumTenMinute(ring) {
  return sumTrailing(ring, [D1_SLOTS, D7_SLOTS], TEN_MINUTE_WINDOW_KEYS)
}

function sumSixHour(ring) {
  return sumTrailing(ring, [D30_SLOTS, Y1_SLOTS], SIX_HOUR_WINDOW_KEYS)
}

/**
 * Mount the observer and the state route.
 * @param ctx - root Context of the profile composition.
 */
export function apply(ctx) {
  // The bundle ships its own placement cell on the plugin's detail page, so
  // suppress the auto-generated generic config form for this same row;
  // otherwise the row would render a second, generic settings surface. This is
  // a HOST call by construction: only the Host can register an instance page
  // policy (`settings.configure`). Guarded, because a policy conflict must not
  // fail the boot — and a deployment with no settings service simply keeps the
  // generic form.
  ctx.inject(['settings'], child => child.effect(() => {
    try {
      return child.settings.configure({ auto: false }, ctx.fiber)
    } catch (error) {
      warn(ctx, `${name}: the automatic settings page could not be suppressed: ${errorMessage(error)}`)
      return () => {}
    }
  }))

  /** Global rings: every Session of the process writes into the same five. */
  const fine = createRing(FINE_WIDTH_MS, FINE_SLOTS)
  const second = createRing(SECOND_WIDTH_MS, SECOND_SLOTS)
  const minute = createRing(MINUTE_WIDTH_MS, MINUTE_SLOTS)
  const tenMinute = createRing(TEN_MINUTE_WIDTH_MS, TEN_MINUTE_SLOTS)
  const sixHour = createRing(SIX_HOUR_WIDTH_MS, SIX_HOUR_SLOTS)
  /** Session ids currently live in the Session store. */
  const live = new Set()
  /** Model streams open right now, across every Session. */
  let inflight = 0
  /** Streams that settled with exact provider usage. */
  let usageStreams = 0
  /** Streams that ended (or were abandoned) without a usage chunk. */
  let abortedWithoutUsage = 0
  /** Observation start every denominator measures from; includes persisted downtime. */
  let observationStartedAt = MODULE_STARTED_AT
  /** Persistence status exposed in the snapshot: ok, unavailable, or error. */
  let persistence = 'unavailable'
  /** Last persistence failure, when any; surfaced in the snapshot. */
  let persistenceError
  /** Whether the initial rings came from a rate file. */
  let restoredFromDisk = false
  /** Wall clock of the last successful save, restored or written. */
  let lastSavedAt
  /** Whether persisted buckets changed since the last successful save. */
  let dirty = false
  /** Whether an asynchronous flush is crossing the disk right now. */
  let flushing = false
  /** A flush request that arrived while one was in flight. */
  let flushAgain = false
  /** Whether the plugin effect was disposed. */
  let disposed = false
  /** The periodic flush timer, unref'd and cleared on dispose. */
  let flushTimer

  const dataDir = resolveDataDirectory(ctx)
  const ratePath = dataDir === undefined ? undefined : join(dataDir, RATE_FILE)
  const tempPath = ratePath === undefined ? undefined : `${ratePath}.tmp`
  const backupPath = ratePath === undefined ? undefined : `${ratePath}.bak`

  /** Record a persistence failure without ever throwing out of the plugin. */
  function notePersistenceError(error) {
    persistence = 'error'
    persistenceError = errorMessage(error)
  }

  /** Serialize all five rings into the sparse, retained v2 payload. */
  function ratePayload() {
    const now = Date.now()
    const slots = {
      fine: slotOf(now, FINE_WIDTH_MS),
      seconds: slotOf(now, SECOND_WIDTH_MS),
      minutes: slotOf(now, MINUTE_WIDTH_MS),
      tenMinutes: slotOf(now, TEN_MINUTE_WIDTH_MS),
      sixHours: slotOf(now, SIX_HOUR_WIDTH_MS),
    }
    advanceTo(fine, slots.fine)
    advanceTo(second, slots.seconds)
    advanceTo(minute, slots.minutes)
    advanceTo(tenMinute, slots.tenMinutes)
    advanceTo(sixHour, slots.sixHours)
    /** Collect one ring's live, non-zero buckets; retention is its own width. */
    const collect = (ring, nowSlot) => {
      const out = []
      const first = Math.max(0, nowSlot - ring.slots + 1)
      for (let slot = first; slot <= nowSlot; slot += 1) {
        const index = mod(slot, ring.slots)
        const output = ring.output[index]
        const input = ring.input[index]
        const cacheRead = ring.cacheRead[index]
        if (output !== 0 || input !== 0 || cacheRead !== 0) out.push([slot, output, input, cacheRead])
      }
      return out
    }
    const rings = {
      fine: collect(fine, slots.fine),
      seconds: collect(second, slots.seconds),
      minutes: collect(minute, slots.minutes),
      tenMinutes: collect(tenMinute, slots.tenMinutes),
      sixHours: collect(sixHour, slots.sixHours),
    }
    return { v: PERSIST_VERSION, savedAt: now, observationStartedAt, rings }
  }

  /**
   * Whether the current main file decodes. A corrupt main must never be copied
   * over a good `.bak`: after a corrupt-main boot the backup is the only
   * recovery copy, and overwriting it before the replacement lands would lose
   * that generation.
   */
  function mainUsable() {
    if (ratePath === undefined || !existsSync(ratePath)) return false
    try {
      return decodeRateFile(readFileSync(ratePath)) !== undefined
    } catch {
      return false
    }
  }

  /** Best-effort copy of the last good main file before it is replaced. */
  function backupMain() {
    if (ratePath === undefined || backupPath === undefined || !mainUsable()) return
    try {
      copyFileSync(ratePath, backupPath)
    } catch {
      // The backup is best-effort; the main write is still atomic.
    }
  }

  /** Synchronous final save, used when the plugin is disposed. */
  function flushSync() {
    // A periodic async write may be in flight with the dirty flag already
    // consumed; the final save still writes the current rings, which are newer.
    if (dataDir === undefined || ratePath === undefined || tempPath === undefined) return
    if (!dirty && !flushing) return
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      const body = gzipSync(Buffer.from(JSON.stringify(ratePayload())))
      writeFileSync(tempPath, body, { mode: 0o600 })
      backupMain()
      renameSync(tempPath, ratePath)
      dirty = false
      lastSavedAt = Date.now()
      persistence = 'ok'
      persistenceError = undefined
    } catch (error) {
      notePersistenceError(error)
    }
  }

  /**
   * Periodic save. One write at a time: a request arriving mid-write queues
   * exactly one rerun, and a clean history performs no I/O at all.
   */
  async function flush() {
    if (dataDir === undefined || ratePath === undefined || tempPath === undefined || !dirty) return
    if (flushing) {
      flushAgain = true
      return
    }
    flushing = true
    try {
      const body = gzipSync(Buffer.from(JSON.stringify(ratePayload())))
      // Consume the dirty flag now, so a bucket that changes while this write is
      // in flight leaves the history dirty for the next flush instead of being
      // cleared by this one.
      dirty = false
      await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 })
      await fsp.writeFile(tempPath, body, { mode: 0o600 })
      if (disposed) {
        // The synchronous dispose save already wrote a newer payload; do not
        // let this older temp file overwrite it.
        dirty = true
        return
      }
      if (backupPath !== undefined && mainUsable()) {
        await fsp.copyFile(ratePath, backupPath).catch(() => {})
      }
      await fsp.rename(tempPath, ratePath)
      lastSavedAt = Date.now()
      persistence = 'ok'
      persistenceError = undefined
    } catch (error) {
      dirty = true
      notePersistenceError(error)
    } finally {
      flushing = false
      if (flushAgain) {
        flushAgain = false
        void flush()
      }
    }
  }

  /** Seed one ring from persisted buckets, dropping future and expired slots. */
  function restoreRing(ring, entries, nowSlot) {
    ring.cursor = nowSlot
    for (const entry of entries) {
      const bucket = persistedBucket(entry)
      if (bucket === undefined) continue
      if (bucket.slot > nowSlot || nowSlot - bucket.slot >= ring.slots) continue
      const index = mod(bucket.slot, ring.slots)
      ring.output[index] += bucket.values.output
      ring.input[index] += bucket.values.input
      ring.cacheRead[index] += bucket.values.cacheRead
    }
  }

  /**
   * Migrate a v1 ring into one of the new coarser rings by aggregating every
   * source bucket into the target slot containing its start. v1 persisted a
   * 1 s ring and a 1 min ring; the old minute buckets seed the new 10 min and
   * 6 h rings, while old second/minute buckets map directly onto the new
   * 1 s/1 min rings (dropped only where they fall outside the shorter span).
   */
  function restoreScaled(ring, entries, sourceWidthMs, nowSlot) {
    ring.cursor = nowSlot
    const sourceNow = slotOf(Date.now(), sourceWidthMs)
    for (const entry of entries) {
      const bucket = persistedBucket(entry)
      if (bucket === undefined) continue
      if (bucket.slot > sourceNow) continue
      const targetSlot = Math.floor((bucket.slot * sourceWidthMs) / ring.widthMs)
      if (targetSlot > nowSlot || nowSlot - targetSlot >= ring.slots) continue
      const index = mod(targetSlot, ring.slots)
      ring.output[index] += bucket.values.output
      ring.input[index] += bucket.values.input
      ring.cacheRead[index] += bucket.values.cacheRead
    }
  }

  /** Load the rate file (main, then the previous good backup); never throws. */
  function restore() {
    if (ratePath === undefined || backupPath === undefined || persistence !== 'ok') return
    for (const candidate of [ratePath, backupPath]) {
      if (!existsSync(candidate)) continue
      let payload
      try {
        payload = decodeRateFile(readFileSync(candidate))
      } catch (error) {
        notePersistenceError(error)
        continue
      }
      if (payload === undefined) continue
      const now = Date.now()
      if (payload.v === 1) {
        restoreRing(second, payload.seconds, slotOf(now, SECOND_WIDTH_MS))
        restoreRing(minute, payload.minutes, slotOf(now, MINUTE_WIDTH_MS))
        restoreScaled(tenMinute, payload.minutes, MINUTE_WIDTH_MS, slotOf(now, TEN_MINUTE_WIDTH_MS))
        restoreScaled(sixHour, payload.minutes, MINUTE_WIDTH_MS, slotOf(now, SIX_HOUR_WIDTH_MS))
      } else {
        restoreRing(fine, payload.rings.fine, slotOf(now, FINE_WIDTH_MS))
        restoreRing(second, payload.rings.seconds, slotOf(now, SECOND_WIDTH_MS))
        restoreRing(minute, payload.rings.minutes, slotOf(now, MINUTE_WIDTH_MS))
        restoreRing(tenMinute, payload.rings.tenMinutes, slotOf(now, TEN_MINUTE_WIDTH_MS))
        restoreRing(sixHour, payload.rings.sixHours, slotOf(now, SIX_HOUR_WIDTH_MS))
      }
      observationStartedAt = Math.min(MODULE_STARTED_AT, payload.observationStartedAt)
      lastSavedAt = payload.savedAt
      restoredFromDisk = true
      persistence = 'ok'
      persistenceError = undefined
      return
    }
  }

  if (dataDir !== undefined) {
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      persistence = 'ok'
    } catch (error) {
      notePersistenceError(error)
    }
  }
  restore()

  /** Absolute slot of the current instant in one ring's resolution. */
  const slotNow = (ring) => slotOf(Date.now(), ring.widthMs)

  /** A non-negative provider count, or undefined when the field is unusable. */
  const countOf = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

  /**
   * Record a delta-estimated output amount at its arrival instant in all five
   * rings, remembering each touched slot so settlement can rescale it.
   */
  function shapeOutput(state, chars) {
    if (!(chars > 0)) return
    const tokens = chars / CHARS_PER_TOKEN
    const at = Date.now()
    const fineSlot = slotOf(at, FINE_WIDTH_MS)
    const secondSlot = slotOf(at, SECOND_WIDTH_MS)
    const minuteSlot = slotOf(at, MINUTE_WIDTH_MS)
    const tenMinuteSlot = slotOf(at, TEN_MINUTE_WIDTH_MS)
    const sixHourSlot = slotOf(at, SIX_HOUR_WIDTH_MS)
    if (addAt(fine, fineSlot, fine.output, tokens)) {
      state.fineTouched.set(fineSlot, (state.fineTouched.get(fineSlot) ?? 0) + tokens)
      pruneTouched(state.fineTouched, fine)
    }
    if (addAt(second, secondSlot, second.output, tokens)) {
      state.secondTouched.set(secondSlot, (state.secondTouched.get(secondSlot) ?? 0) + tokens)
      pruneTouched(state.secondTouched, second)
    }
    if (addAt(minute, minuteSlot, minute.output, tokens)) {
      state.minuteTouched.set(minuteSlot, (state.minuteTouched.get(minuteSlot) ?? 0) + tokens)
      pruneTouched(state.minuteTouched, minute)
    }
    if (addAt(tenMinute, tenMinuteSlot, tenMinute.output, tokens)) {
      state.tenMinuteTouched.set(tenMinuteSlot, (state.tenMinuteTouched.get(tenMinuteSlot) ?? 0) + tokens)
      pruneTouched(state.tenMinuteTouched, tenMinute)
    }
    if (addAt(sixHour, sixHourSlot, sixHour.output, tokens)) {
      state.sixHourTouched.set(sixHourSlot, (state.sixHourTouched.get(sixHourSlot) ?? 0) + tokens)
      pruneTouched(state.sixHourTouched, sixHour)
    }
    state.estimatedOutput += tokens
    // All five rings are persisted; shape changes are saved by the next flush.
    dirty = true
  }

  /**
   * Scale one stream's shaped estimates so they sum to the provider's exact
   * count. Each touched slot keeps its share of the stream's shape; slots that
   * have already revolved are skipped, which is the only source of residual
   * difference between the shaped curve and the exact total.
   */
  function rescale(touched, ring, target, ratio) {
    for (const [slot, tokens] of touched) {
      const delta = tokens * (ratio - 1)
      if (delta === 0) continue
      addAt(ring, slot, target, delta)
    }
  }

  /**
   * Attribute a request-side lump to the dispatch slot.
   *
   * The fine ring (10 s span) drops a lump older than its span: the 3 s and 10 s
   * rates must not resurrect input consumed earlier. The four wider rings fall
   * back to the current slot past their span, so a long-lived stream cannot
   * silently lose its input from every window. Each ring covers all shorter
   * windows nested inside it as well.
   */
  function attribute(ring, startSlot, target, amount, fallbackToNow) {
    if (amount === undefined || amount <= 0) return
    if (addAt(ring, startSlot, target, amount)) return
    if (fallbackToNow) addAt(ring, slotNow(ring), target, amount)
  }

  /** Settle one attempt against its exact provider usage. */
  function settle(state, usage) {
    const output = countOf(usage.outputTokens)
    const input = countOf(usage.inputTokens)
    const cacheRead = countOf(usage.cacheReadTokens)

    if (output !== undefined) {
      if (state.estimatedOutput > 0) {
        const ratio = output / state.estimatedOutput
        if (ratio !== 1) {
          rescale(state.fineTouched, fine, fine.output, ratio)
          rescale(state.secondTouched, second, second.output, ratio)
          rescale(state.minuteTouched, minute, minute.output, ratio)
          rescale(state.tenMinuteTouched, tenMinute, tenMinute.output, ratio)
          rescale(state.sixHourTouched, sixHour, sixHour.output, ratio)
        }
      } else {
        // No delta carried output (a bare tool call, an empty answer): book the
        // exact count at the current slot rather than dropping it.
        addAt(fine, slotNow(fine), fine.output, output)
        addAt(second, slotNow(second), second.output, output)
        addAt(minute, slotNow(minute), minute.output, output)
        addAt(tenMinute, slotNow(tenMinute), tenMinute.output, output)
        addAt(sixHour, slotNow(sixHour), sixHour.output, output)
      }
    }

    attribute(fine, state.fineStart, fine.input, input, false)
    attribute(second, state.secondStart, second.input, input, true)
    attribute(minute, state.minuteStart, minute.input, input, true)
    attribute(tenMinute, state.tenMinuteStart, tenMinute.input, input, true)
    attribute(sixHour, state.sixHourStart, sixHour.input, input, true)
    attribute(fine, state.fineStart, fine.cacheRead, cacheRead, false)
    attribute(second, state.secondStart, second.cacheRead, cacheRead, true)
    attribute(minute, state.minuteStart, minute.cacheRead, cacheRead, true)
    attribute(tenMinute, state.tenMinuteStart, tenMinute.cacheRead, cacheRead, true)
    attribute(sixHour, state.sixHourStart, sixHour.cacheRead, cacheRead, true)
    dirty = true
  }

  // Process-wide waterfall: one wrapper around every model stream. `sessionId`
  // is not needed for the global rings, but the dispatch clock is: providers
  // report input usage only at settlement.
  ctx.on('llm/stream', (options, next) => {
    const startedAt = Date.now()
    const state = {
      fineStart: slotOf(startedAt, FINE_WIDTH_MS),
      secondStart: slotOf(startedAt, SECOND_WIDTH_MS),
      minuteStart: slotOf(startedAt, MINUTE_WIDTH_MS),
      tenMinuteStart: slotOf(startedAt, TEN_MINUTE_WIDTH_MS),
      sixHourStart: slotOf(startedAt, SIX_HOUR_WIDTH_MS),
      estimatedOutput: 0,
      fineTouched: new Map(),
      secondTouched: new Map(),
      minuteTouched: new Map(),
      tenMinuteTouched: new Map(),
      sixHourTouched: new Map(),
      settled: false,
    }

    // Counted inside the generator: a stream abandoned before its first pull
    // never starts, so it must not leave the counter looking active.
    return (async function* observe() {
      inflight += 1
      try {
        for await (const chunk of next()) {
          const type = chunk?.type
          if (type === 'usage') {
            if (!state.settled && chunk.usage !== null && chunk.usage !== undefined) {
              state.settled = true
              usageStreams += 1
              settle(state, chunk.usage)
            }
          } else if (type === 'text-delta' || type === 'reasoning-delta') {
            // A provider reports its exact total once; later deltas belong to
            // no counted output (and would double-count if shaped).
            if (!state.settled && typeof chunk.text === 'string') shapeOutput(state, chunk.text.length)
          } else if (type === 'tool-call-delta') {
            // `name` is protocol, not generated text, so only the argument
            // fragment is counted.
            if (!state.settled && typeof chunk.argumentsDelta === 'string') shapeOutput(state, chunk.argumentsDelta.length)
          }
          yield chunk
        }
      } finally {
        inflight = Math.max(0, inflight - 1)
        // The shaped estimates stay in place: for a stream whose provider never
        // reported usage they are the best evidence available.
        if (!state.settled) abortedWithoutUsage += 1
      }
    })()
  })

  const remember = (session) => {
    if (session !== null && session !== undefined && typeof session.id === 'string') live.add(session.id)
  }

  for (const session of ctx.sessions.list()) remember(session)
  ctx.on('session/created', remember)
  ctx.on('session/disposed', (session) => {
    if (session !== null && session !== undefined) live.delete(session.id)
  })

  /** Tokens per second over `windowSeconds`, never NaN and never negative. */
  function rateOf(tokens, windowSeconds, uptimeSeconds) {
    const span = Math.min(windowSeconds, uptimeSeconds)
    if (!(span > 0)) return 0
    const value = tokens / span
    // Two decimals keep the payload small and stable without hiding a real rate.
    return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : 0
  }

  function ratesFor(fineSums, secondSums, minuteSums, tenMinuteSums, sixHourSums, observationSeconds) {
    return {
      // Downtime inside a window counts as zero rate: the denominator measures
      // from the earliest observed instant, not from this process's start.
      s3: rateOf(fineSums.s3, S3_SECONDS, observationSeconds),
      s10: rateOf(fineSums.s10, S10_SECONDS, observationSeconds),
      m1: rateOf(secondSums.m1, M1_SECONDS, observationSeconds),
      m10: rateOf(secondSums.m10, M10_SECONDS, observationSeconds),
      h1: rateOf(minuteSums.h1, H1_SECONDS, observationSeconds),
      h8: rateOf(minuteSums.h8, H8_SECONDS, observationSeconds),
      d1: rateOf(tenMinuteSums.d1, D1_SECONDS, observationSeconds),
      d7: rateOf(tenMinuteSums.d7, D7_SECONDS, observationSeconds),
      d30: rateOf(sixHourSums.d30, D30_SECONDS, observationSeconds),
      y1: rateOf(sixHourSums.y1, Y1_SECONDS, observationSeconds),
    }
  }

  function snapshot() {
    const at = Date.now()
    // Advance before reading, so slots that elapsed without traffic read as
    // zero instead of exposing the previous revolution's stale values.
    advanceTo(fine, slotOf(at, FINE_WIDTH_MS))
    advanceTo(second, slotOf(at, SECOND_WIDTH_MS))
    advanceTo(minute, slotOf(at, MINUTE_WIDTH_MS))
    advanceTo(tenMinute, slotOf(at, TEN_MINUTE_WIDTH_MS))
    advanceTo(sixHour, slotOf(at, SIX_HOUR_WIDTH_MS))

    const observationMs = Math.max(0, at - observationStartedAt)
    const observationSeconds = observationMs / 1_000
    const fineTotals = sumFine(fine)
    const secondTotals = sumSecond(second)
    const minuteTotals = sumMinute(minute)
    const tenMinuteTotals = sumTenMinute(tenMinute)
    const sixHourTotals = sumSixHour(sixHour)

    return {
      output: ratesFor(fineTotals.output, secondTotals.output, minuteTotals.output,
        tenMinuteTotals.output, sixHourTotals.output, observationSeconds),
      input: ratesFor(fineTotals.input, secondTotals.input, minuteTotals.input,
        tenMinuteTotals.input, sixHourTotals.input, observationSeconds),
      cacheRead: ratesFor(fineTotals.cacheRead, secondTotals.cacheRead, minuteTotals.cacheRead,
        tenMinuteTotals.cacheRead, sixHourTotals.cacheRead, observationSeconds),
      inflight,
      sessions: live.size,
      updatedAt: at,
      coverage: {
        usageStreams,
        abortedWithoutUsage,
        uptimeMs: observationMs,
        observationStartedAt,
        restoredFromDisk,
        savedAt: lastSavedAt ?? null,
        persistence,
        ...(persistenceError === undefined ? {} : { persistenceError }),
      },
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_PATH,
    // Read-only aggregate of local token rates; the Web listener binds to
    // loopback and the snapshot carries no message content.
    auth: 'anonymous',
    handler(request, response) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, {
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
          'content-type': 'text/plain; charset=utf-8',
        })
        response.end('method not allowed')
        return
      }
      const body = JSON.stringify(snapshot())
      response.writeHead(200, {
        'cache-control': 'no-store, max-age=0',
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'x-content-type-options': 'nosniff',
      })
      response.end(request.method === 'HEAD' ? undefined : body)
    },
  }), 'dsh-global-tps: state route')

  // Persistence lifetime: a periodic dirty-only save while running, and one
  // synchronous final save on dispose so a clean shutdown loses nothing.
  if (dataDir !== undefined) {
    flushTimer = setInterval(() => {
      if (!disposed && dirty) void flush()
    }, FLUSH_INTERVAL_MS)
    flushTimer.unref?.()
  }
  ctx.effect(() => () => {
    disposed = true
    if (flushTimer !== undefined) clearInterval(flushTimer)
    flushSync()
  }, 'dsh-global-tps: rate persistence')
}
