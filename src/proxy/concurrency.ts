export interface SemaphoreLease {
  readonly waitedMs: number
  release(): void
}

export interface SemaphoreSnapshot {
  readonly active: number
  readonly queued: number
  readonly limit: number
}

interface Waiter {
  readonly enqueuedAt: number
  readonly resolve: (lease: SemaphoreLease) => void
  readonly reject: (error: Error) => void
  readonly signal?: AbortSignal
  abortListener?: () => void
}

const DEFAULT_MAX_CONCURRENT = 10
let didWarnInvalidMaxConcurrent = false
let didWarnInvalidMaxConcurrentPerProfile = false
let processSdkSemaphore: AbortableSemaphore | undefined
let processProfileSemaphorePool: ProfileSemaphorePool | undefined

export function requestCancelledError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  return new DOMException(
    typeof reason === "string" && reason ? reason : "The request was cancelled",
    "AbortError",
  )
}

export function resolveMaxConcurrent(
  source: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): number {
  const raw = source.MERIDIAN_MAX_CONCURRENT ?? source.CLAUDE_PROXY_MAX_CONCURRENT
  if (raw === undefined) return DEFAULT_MAX_CONCURRENT

  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }

  if (!didWarnInvalidMaxConcurrent) {
    didWarnInvalidMaxConcurrent = true
    warn(`[PROXY] Invalid MERIDIAN_MAX_CONCURRENT value \"${raw}\"; using default ${DEFAULT_MAX_CONCURRENT}`)
  }
  return DEFAULT_MAX_CONCURRENT
}

export function resolveMaxConcurrentPerProfile(
  source: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): number | undefined {
  const raw = source.MERIDIAN_MAX_CONCURRENT_PER_PROFILE
  if (raw === undefined || raw.trim() === "") return undefined

  if (/^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }

  if (!didWarnInvalidMaxConcurrentPerProfile) {
    didWarnInvalidMaxConcurrentPerProfile = true
    warn(`[PROXY] Invalid MERIDIAN_MAX_CONCURRENT_PER_PROFILE value \"${raw}\"; per-profile limit disabled`)
  }
  return undefined
}

function assertPositiveLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("Semaphore limit must be a positive integer")
  }
  return limit
}

/** FIFO semaphore whose queued acquisitions can be cancelled safely. */
export class AbortableSemaphore {
  private activeCount = 0
  private currentLimit: number
  private readonly waiters: Waiter[] = []

  constructor(limit: number) {
    this.currentLimit = assertPositiveLimit(limit)
  }

  get limit(): number {
    return this.currentLimit
  }

  /**
   * Change the budget in place.
   *
   * Mutating beats swapping the instance: queued waiters and in-flight leases
   * belong to this object, so replacing it would strand them holding permits
   * nobody counts. Raising the limit immediately grants whoever is already
   * waiting; lowering it never revokes a live lease — the extra permits simply
   * stop being reissued as the current holders release, so the semaphore
   * converges on the new budget without killing work already underway.
   */
  setLimit(next: number): void {
    const limit = assertPositiveLimit(next)
    if (limit === this.currentLimit) return
    const raised = limit > this.currentLimit
    this.currentLimit = limit
    if (raised) this.grantNext()
  }

  get snapshot(): SemaphoreSnapshot {
    return { active: this.activeCount, queued: this.waiters.length, limit: this.currentLimit }
  }

  acquire(signal?: AbortSignal): Promise<SemaphoreLease> {
    if (signal?.aborted) return Promise.reject(requestCancelledError(signal.reason))

    const enqueuedAt = Date.now()
    if (this.activeCount < this.limit && this.waiters.length === 0) {
      this.activeCount++
      return Promise.resolve(this.createLease(enqueuedAt))
    }

    return new Promise<SemaphoreLease>((resolve, reject) => {
      const waiter: Waiter = { enqueuedAt, resolve, reject, signal }
      if (signal) {
        waiter.abortListener = () => {
          const index = this.waiters.indexOf(waiter)
          if (index === -1) return
          this.waiters.splice(index, 1)
          reject(requestCancelledError(signal.reason))
        }
        signal.addEventListener("abort", waiter.abortListener, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  /**
   * Take a permit now or not at all, for background work that must never
   * delay a client request: it never queues, never goes ahead of a waiter,
   * and leaves `reserve` permits free for whoever arrives next.
   */
  tryAcquire(reserve = 0): SemaphoreLease | undefined {
    if (this.waiters.length > 0 || this.activeCount + 1 + Math.max(0, reserve) > this.limit) return undefined
    this.activeCount++
    return this.createLease(Date.now())
  }

  private createLease(enqueuedAt: number): SemaphoreLease {
    let released = false
    return {
      waitedMs: Date.now() - enqueuedAt,
      release: () => {
        if (released) return
        released = true
        this.activeCount--
        this.grantNext()
      },
    }
  }

  private grantNext(): void {
    while (this.activeCount < this.limit) {
      const waiter = this.waiters.shift()
      if (!waiter) return
      if (waiter.abortListener && waiter.signal) {
        waiter.signal.removeEventListener("abort", waiter.abortListener)
      }
      if (waiter.signal?.aborted) {
        waiter.reject(requestCancelledError(waiter.signal.reason))
        continue
      }
      this.activeCount++
      waiter.resolve(this.createLease(waiter.enqueuedAt))
    }
  }
}

/**
 * Per-profile SDK subprocess budgets. Every profile gets its own FIFO semaphore
 * so a burst on one account queues only that account instead of starving other
 * accounts' global permits.
 */
export class ProfileSemaphorePool {
  private currentLimit: number
  private readonly semaphores = new Map<string, AbortableSemaphore>()

  constructor(limit: number) {
    this.currentLimit = assertPositiveLimit(limit)
  }

  get limit(): number {
    return this.currentLimit
  }

  setLimit(next: number): void {
    const limit = assertPositiveLimit(next)
    if (limit === this.currentLimit) return
    this.currentLimit = limit
    for (const semaphore of this.semaphores.values()) {
      semaphore.setLimit(limit)
    }
  }

  forProfile(profileId: string): AbortableSemaphore {
    const key = profileId || "default"
    let semaphore = this.semaphores.get(key)
    if (!semaphore) {
      semaphore = new AbortableSemaphore(this.currentLimit)
      this.semaphores.set(key, semaphore)
    }
    return semaphore
  }

  snapshot(profileId: string): SemaphoreSnapshot {
    const key = profileId || "default"
    const semaphore = this.semaphores.get(key)
    if (!semaphore) return { active: 0, queued: 0, limit: this.currentLimit }
    return semaphore.snapshot
  }

  snapshots(): Record<string, SemaphoreSnapshot> {
    const result: Record<string, SemaphoreSnapshot> = {}
    for (const [id, semaphore] of this.semaphores) {
      const snap = semaphore.snapshot
      if (snap.active > 0 || snap.queued > 0) {
        result[id] = snap
      }
    }
    return result
  }
}

/**
 * Acquire a per-profile permit FIRST, then a global permit SECOND.
 * Ordering matters: waiters for a full profile stay on that profile's queue
 * and never pin global permits that healthy profiles need.
 */
export async function acquireCombinedLease(
  profileSemaphore: AbortableSemaphore | undefined,
  globalSemaphore: AbortableSemaphore,
  signal?: AbortSignal,
): Promise<SemaphoreLease> {
  if (!profileSemaphore) return globalSemaphore.acquire(signal)

  const startedAt = Date.now()
  const profileLease = await profileSemaphore.acquire(signal)
  let globalLease: SemaphoreLease
  try {
    globalLease = await globalSemaphore.acquire(signal)
  } catch (error) {
    profileLease.release()
    throw error
  }
  let released = false
  return {
    waitedMs: Date.now() - startedAt,
    release: () => {
      if (released) return
      released = true
      globalLease.release()
      profileLease.release()
    },
  }
}

/** Non-blocking dual-permit acquisition for background work (e.g. keepalive). */
export function tryAcquireCombinedLease(
  profileSemaphore: AbortableSemaphore | undefined,
  globalSemaphore: AbortableSemaphore,
  reserve = 0,
): SemaphoreLease | undefined {
  if (!profileSemaphore) return globalSemaphore.tryAcquire(reserve)

  const profileLease = profileSemaphore.tryAcquire(reserve)
  if (!profileLease) return undefined
  const globalLease = globalSemaphore.tryAcquire(reserve)
  if (!globalLease) {
    profileLease.release()
    return undefined
  }
  let released = false
  return {
    waitedMs: 0,
    release: () => {
      if (released) return
      released = true
      globalLease.release()
      profileLease.release()
    },
  }
}

/**
 * One SDK subprocess budget per process, shared by every ProxyServer instance.
 *
 * The identity of the semaphore is stable — every caller gets the same object,
 * which is the whole point of a shared budget — but its limit is reconciled
 * against the environment on each call. Caching the limit at first use made the
 * value depend on which proxy happened to start first, so a later instance (or
 * a test that set MERIDIAN_MAX_CONCURRENT) was silently ignored.
 */
export function getProcessSdkSemaphore(): AbortableSemaphore {
  const limit = resolveMaxConcurrent()
  if (!processSdkSemaphore) {
    processSdkSemaphore = new AbortableSemaphore(limit)
    return processSdkSemaphore
  }
  processSdkSemaphore.setLimit(limit)
  return processSdkSemaphore
}

export function getProcessProfileSemaphorePool(): ProfileSemaphorePool | undefined {
  const limit = resolveMaxConcurrentPerProfile()
  if (limit === undefined) {
    processProfileSemaphorePool = undefined
    return undefined
  }
  if (!processProfileSemaphorePool) {
    processProfileSemaphorePool = new ProfileSemaphorePool(limit)
    return processProfileSemaphorePool
  }
  processProfileSemaphorePool.setLimit(limit)
  return processProfileSemaphorePool
}

/** Reset process-scoped state between tests that override concurrency env vars. */
export function resetProcessSdkSemaphoreForTests(): void {
  processSdkSemaphore = undefined
  processProfileSemaphorePool = undefined
  didWarnInvalidMaxConcurrent = false
  didWarnInvalidMaxConcurrentPerProfile = false
}
