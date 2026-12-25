import { afterEach, describe, expect, test } from "bun:test"
import { startProxyServer } from "../proxy/server.js"
import {
  AbortableSemaphore,
  ProfileSemaphorePool,
  acquireCombinedLease,
  getProcessProfileSemaphorePool,
  resetProcessSdkSemaphoreForTests,
  resolveMaxConcurrentPerProfile,
  tryAcquireCombinedLease,
} from "../proxy/concurrency.js"

describe("per-profile concurrency semaphore", () => {
  const savedEnv = process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE
    else process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE = savedEnv
    resetProcessSdkSemaphoreForTests()
  })

  test("resolveMaxConcurrentPerProfile parses valid integers and disables on unset/invalid", () => {
    const warnings: string[] = []
    expect(resolveMaxConcurrentPerProfile({}, (m) => warnings.push(m))).toBeUndefined()
    expect(resolveMaxConcurrentPerProfile({ MERIDIAN_MAX_CONCURRENT_PER_PROFILE: "   " }, (m) => warnings.push(m))).toBeUndefined()
    expect(resolveMaxConcurrentPerProfile({ MERIDIAN_MAX_CONCURRENT_PER_PROFILE: "11" }, (m) => warnings.push(m))).toBe(11)
    expect(warnings).toHaveLength(0)

    expect(resolveMaxConcurrentPerProfile({ MERIDIAN_MAX_CONCURRENT_PER_PROFILE: "0" }, (m) => warnings.push(m))).toBeUndefined()
    expect(resolveMaxConcurrentPerProfile({ MERIDIAN_MAX_CONCURRENT_PER_PROFILE: "abc" }, (m) => warnings.push(m))).toBeUndefined()
    expect(warnings).toHaveLength(1)
  })

  test("40 concurrent requests on one profile never exceed per-profile limit while another profile proceeds immediately", async () => {
    const globalSem = new AbortableSemaphore(33)
    const profiles = new ProfileSemaphorePool(11)

    let activeA = 0
    let peakA = 0
    let completedA = 0
    let activeBStartedWhileAQueued = 0

    const releaseGateA: Array<() => void> = []

    const tasksA = Array.from({ length: 40 }, () =>
      (async () => {
        const lease = await acquireCombinedLease(profiles.forProfile("personal"), globalSem)
        activeA++
        peakA = Math.max(peakA, activeA)
        try {
          await new Promise<void>((resolve) => {
            if (releaseGateA.length < 11) {
              releaseGateA.push(resolve)
            } else {
              setTimeout(resolve, 2)
            }
          })
        } finally {
          activeA--
          completedA++
          lease.release()
        }
      })(),
    )

    // Wait until profile A holds all 11 combined permits (both profile + global) and queues the remaining 29
    while (releaseGateA.length < 11 || profiles.snapshot("personal").queued < 29) {
      await new Promise((r) => setTimeout(r, 1))
    }

    // Global semaphore must only have 11 active (the 29 queued on personal must NOT pin global permits)
    expect(globalSem.snapshot.active).toBe(11)
    expect(globalSem.snapshot.queued).toBe(0)

    // Profile B must proceed immediately even while 29 requests are queued on profile A
    const tasksB = Array.from({ length: 5 }, async () => {
      const lease = await acquireCombinedLease(profiles.forProfile("work"), globalSem)
      if (profiles.snapshot("personal").queued > 0) activeBStartedWhileAQueued++
      lease.release()
    })
    await Promise.all(tasksB)
    expect(activeBStartedWhileAQueued).toBe(5)

    // Unblock initial 11 on A and let all 40 finish
    for (const r of releaseGateA) r()
    await Promise.all(tasksA)

    expect(completedA).toBe(40)
    expect(peakA).toBe(11)
    expect(globalSem.snapshot.active).toBe(0)
    expect(profiles.snapshot("personal").active).toBe(0)
    expect(profiles.snapshot("personal").queued).toBe(0)
  })

  test("abort while waiting for global permit releases the already-acquired profile permit", async () => {
    const globalSem = new AbortableSemaphore(1)
    const profiles = new ProfileSemaphorePool(2)

    // Hold the single global permit on profile B
    const blocker = await acquireCombinedLease(profiles.forProfile("work"), globalSem)
    expect(globalSem.snapshot.active).toBe(1)

    // Request on profile A acquires profile A's permit, then queues on globalSem
    const ac = new AbortController()
    const pending = acquireCombinedLease(profiles.forProfile("personal"), globalSem, ac.signal)
    while (globalSem.snapshot.queued < 1) {
      await new Promise((r) => setTimeout(r, 1))
    }
    expect(profiles.snapshot("personal").active).toBe(1)

    ac.abort(new Error("client cancelled"))
    await expect(pending).rejects.toThrow("client cancelled")

    // Profile A's permit MUST be released — zero leak!
    expect(profiles.snapshot("personal").active).toBe(0)
    expect(globalSem.snapshot.queued).toBe(0)

    blocker.release()
    expect(globalSem.snapshot.active).toBe(0)
    expect(profiles.snapshot("work").active).toBe(0)
  })

  test("tryAcquireCombinedLease respects reserve=1 on both semaphores and leaks no profile permit on global miss", async () => {
    const globalSem = new AbortableSemaphore(2)
    const profiles = new ProfileSemaphorePool(2)

    // With limit=2 and reserve=1, 1 permit can be taken; a 2nd must be declined
    const keepalive1 = tryAcquireCombinedLease(profiles.forProfile("personal"), globalSem, 1)
    expect(keepalive1).toBeDefined()
    expect(profiles.snapshot("personal").active).toBe(1)
    expect(globalSem.snapshot.active).toBe(1)

    // Profile B has 0/2 active, but global has 1/2 active so reserve=1 blocks global -> must decline AND leave profile B at 0 active
    const keepaliveB = tryAcquireCombinedLease(profiles.forProfile("work"), globalSem, 1)
    expect(keepaliveB).toBeUndefined()
    expect(profiles.snapshot("work").active).toBe(0)
    expect(globalSem.snapshot.active).toBe(1)

    // Release is idempotent
    keepalive1!.release()
    keepalive1!.release()
    expect(profiles.snapshot("personal").active).toBe(0)
    expect(globalSem.snapshot.active).toBe(0)
  })

  test("getProcessProfileSemaphorePool updates limit in place from env", () => {
    delete process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE
    expect(getProcessProfileSemaphorePool()).toBeUndefined()

    process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE = "11"
    const pool = getProcessProfileSemaphorePool()
    expect(pool).toBeDefined()
    expect(pool!.limit).toBe(11)
    pool!.forProfile("personal")

    process.env.MERIDIAN_MAX_CONCURRENT_PER_PROFILE = "8"
    const samePool = getProcessProfileSemaphorePool()
    expect(samePool).toBe(pool)
    expect(pool!.forProfile("personal").limit).toBe(8)
  })

  test("ProxyServer exposes sdkProfiles on /inflight when maxConcurrentPerProfile is enabled", async () => {
    const server = await startProxyServer({
      port: 0,
      host: "127.0.0.1",
      silent: true,
      maxConcurrent: 4,
      maxConcurrentPerProfile: 2,
    })
    try {
      const addr = server.server.address()
      const boundPort = typeof addr === "object" && addr ? addr.port : 0
      const res = await fetch(`http://127.0.0.1:${boundPort}/inflight`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { sdkProfiles?: Record<string, unknown> }
      expect(body.sdkProfiles).toEqual({})
    } finally {
      await server.close()
    }
  })
})
