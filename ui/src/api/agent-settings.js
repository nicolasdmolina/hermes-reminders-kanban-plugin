import { host } from '@hermes/plugin-sdk'

import { withDeadline } from '../lib/pickup-switch.js'
import { SupersededError } from '../lib/state.js'
import { isRouted, queryKey, request } from './client.js'

export const getAgentSettings = scope => request(scope, '/agent-settings')

export const postAgentSettings = (scope, patch, ownership) => request(scope, '/agent-settings', {
  method: 'POST', body: ownership ? { ...patch, ownership } : patch
})

/** null is a saved default. A missing or malformed field cannot confirm that default. */
export function hasAgentSettings(settings) {
  if (!settings) return false
  const { pickup_lists, model, reasoning } = settings
  return (pickup_lists === null || (Array.isArray(pickup_lists) && pickup_lists.every(id => typeof id === 'string'))) &&
    (model === null || (typeof model?.model === 'string' && typeof model.provider === 'string')) &&
    (reasoning === null || typeof reasoning === 'string')
}

// An SSH route's Desktop profile can be an alias for a different backend profile.
export const settingsKey = (scope, target, ...parts) => target
  ? queryKey(scope, 'pickup-settings', target.boardInstall, target.boardRevision, target.peerInstall, target.install, target.route?.connectionId ?? null, target.route?.profile ?? null, target.route?.targetProfile ?? null, target.revision, ...parts)
  : queryKey(scope, ...parts)

export function pickupRequest(target, method, params = {}) {
  const write = method === 'save_settings' || method === 'maximum'
  const timeout = write ? 90_000 : 15_000
  const name = `plugin.reminders-kanban.pickup.${method}`
  const body = { ...params, at: target.install }
  const call = target.route ? host.requestProfile(target.route, name, body, timeout) : host.request(name, body)
  return write ? call : withDeadline(call, timeout)
}

export function getEfforts(scope, model, target) {
  if (target) return target.efforts(model)
  return request(scope, `/agent-settings/efforts?provider=${encodeURIComponent(model?.provider ?? '')}&model=${encodeURIComponent(model?.model ?? '')}`)
}

/** Many models' levels in one request, in the order asked ({ provider, model } each). */
export const postEfforts = (scope, models) => request(scope, '/agent-settings/efforts', { method: 'POST', body: { models } })

/** Both the native model menu and the row metadata use this dispatcher. */
export function modelRequest(scope, target) {
  return async (method, params) => {
    if (!isRouted(scope)) throw new SupersededError()
    target?.check()
    let result
    if (target?.route) {
      result = await withDeadline(host.requestProfile(target.route, method, { ...params, profile: target.route.targetProfile }, 15_000), 15_000)
    } else if (target) {
      const activeParams = { ...params }
      delete activeParams.profile
      result = await withDeadline(host.request(method, activeParams), 15_000)
    } else {
      result = await host.request(method, { ...params, profile: scope[1] })
    }
    if (!isRouted(scope)) throw new SupersededError()
    target?.check()
    return result
  }
}

/** refresh: Hermes reads each provider's list again instead of its cached one (the host's
 *  Refresh models row). */
export async function getModelCatalog(scope, target, { refresh = false } = {}) {
  const result = await modelRequest(scope, target)('model.options', refresh ? { explicit_only: true, refresh: true } : { explicit_only: true })
  if (!Array.isArray(result?.providers) || result.providers.some(row =>
    !row || !Array.isArray(row.models) || (row.aliases != null && !Array.isArray(row.aliases)) ||
    (row.unavailable_models != null && !Array.isArray(row.unavailable_models))
  )) throw new Error("Couldn't read the model catalog")
  return result
}
