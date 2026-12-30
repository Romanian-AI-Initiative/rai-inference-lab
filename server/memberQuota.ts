import { GatewayError } from './errors.ts'
import { REQUESTS_PER_MINUTE } from './privateOllamaPolicy.ts'

/** One gateway replica. A new browser session cannot reset a member's quota. */
export class MemberQuota {
  private readonly requests = new Map<number, number[]>()

  take(id: number, now: number) {
    const cutoff = now - 60_000
    for (const [key, times] of this.requests) {
      if (times[times.length - 1] <= cutoff) this.requests.delete(key)
    }
    const recent = (this.requests.get(id) ?? []).filter(time => time > cutoff)
    if (recent.length >= REQUESTS_PER_MINUTE || (recent.length === 0 && this.requests.size >= 1024)) {
      throw new GatewayError('quota_exceeded', 'Member request limit reached.', { retryable: true })
    }
    this.requests.set(id, [...recent, now])
  }
}
