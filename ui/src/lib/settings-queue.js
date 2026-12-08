/**
 * queue.submit({ optimistic, build }): `optimistic` shows at once. `build({ acked })` (default:
 * optimistic) runs when the save's turn comes, given what the server acknowledged up to that turn,
 * and returns the patch to send, so a save that must look something up first (a model's reasoning
 * levels) still keeps its place in line. Resolves { ok } or { problem: answer | error }.
 * queue.ack(read, since): a read from the server begun at queue.mark(); pending fields keep their
 * overlay, and fields acknowledged after the read began keep their saved value.
 * queue.view(): what the rows show. queue.saving(field), queue.busy().
 */
export function createSettingsQueue({ post, onChange = () => {} }) {
  let acked = null
  let seq = 0
  // Bumped by every acknowledged save; each field remembers the version that last set it, so a read
  // that began before a save was acknowledged never undoes that save.
  let version = 0
  const ackedAt = {}
  let tail = Promise.resolve()
  const overlay = {}
  const inFlight = new Map()

  const changed = () => onChange(view())
  const view = () => (acked ? { ...acked, ...Object.fromEntries(Object.entries(overlay).map(([field, entry]) => [field, entry.value])) } : null)
  const settle = (mine, fields) => {
    for (const field of fields) if (overlay[field]?.seq === mine) delete overlay[field]
    inFlight.delete(mine)
  }

  const submit = ({ optimistic, build = async () => optimistic, check, ownership }) => {
    const mine = ++seq
    for (const [field, value] of Object.entries(optimistic)) overlay[field] = { value, seq: mine }
    inFlight.set(mine, Object.keys(optimistic))
    changed()
    const run = async () => {
      let patch = optimistic
      try {
        // Every earlier save has settled by now, so `acked` is exactly the state up to this save's
        // place in line: a later click still on its way is not part of it.
        check?.()
        patch = { ...optimistic, ...(await build({ acked: acked ? { ...acked } : null })) }
        for (const [field, value] of Object.entries(patch)) if (!(field in optimistic) && (overlay[field]?.seq ?? 0) <= mine) overlay[field] = { value, seq: mine }
        inFlight.set(mine, Object.keys(patch))
        check?.()
        const answer = await post(patch, ownership)
        if (answer?.status === 'ok') {
          acked = Object.fromEntries(Object.entries(answer).filter(([key]) => key !== 'status'))
          version += 1
          for (const field of Object.keys(patch)) ackedAt[field] = version
          settle(mine, Object.keys(patch))
          changed()
          return { ok: true }
        }
        settle(mine, Object.keys(patch))
        changed()
        return { problem: answer }
      } catch (error) {
        settle(mine, Object.keys(patch))
        changed()
        return { problem: error, error: true }
      }
    }
    const result = tail.then(run)
    tail = result.then(() => undefined)
    return result
  }

  return {
    submit,
    /** Where the acknowledged state stands now: pass it to ack() for a read started at this point. */
    mark: () => version,
    /** A read from the server that began at `since` (mark()). Fields a save acknowledged after the
     *  read began keep that save's value; every other field takes the read, so a refresh still
     *  brings in changes made elsewhere (another window). */
    ack(read, since = version) {
      if (read?.status !== 'ok') return
      const fresh = Object.fromEntries(Object.entries(read).filter(([key]) => key !== 'status'))
      if (acked) for (const [field, at] of Object.entries(ackedAt)) if (at > since && field in acked) fresh[field] = acked[field]
      acked = fresh
      changed()
    },
    view,
    saving: field => [...inFlight.values()].some(fields => fields.includes(field)),
    busy: () => inFlight.size > 0,
    idle: () => tail
  }
}
