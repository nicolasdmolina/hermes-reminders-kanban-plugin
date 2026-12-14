import { useQuery, useQueryClient } from '@hermes/plugin-sdk'
import { useMemo, useState } from 'react'

import { getAgentSettings, getEfforts, getModelCatalog, modelRequest, postAgentSettings, postEfforts, settingsKey } from '../api/agent-settings.js'
import { isRouted, queryKey } from '../api/client.js'
import { catalogModels, defaultModel } from '../lib/agent-settings.js'
import { problemText } from '../lib/delegation-outcomes.js'
import { createSettingsQueue } from '../lib/settings-queue.js'
import { classifyError } from '../lib/state.js'

const without = (object, fields) => Object.fromEntries(Object.entries(object).filter(([key]) => !fields.includes(key)))

export function saveProblem(answer, kind = null) {
  if (kind) return problemText(null, kind)
  if (answer?.reason === 'unreadable' || answer?.reason === 'pickup_lists_unreadable') return "This Mac's saved settings can't be read, so pickup won't start tasks by itself here and changes can't be saved."
  if (answer?.status === 'failed') return "Couldn't save on this Mac. Nothing changed."
  if (answer?.status === 'attention') return "Hermes didn't take that setting."
  return problemText(answer)
}

const clientQueues = new WeakMap()

/** settings: what the rows show (null until read): the server's acknowledged values with every
 *  pending choice on top. A failed save drops its own choice, so the field shows what the server
 *  last acknowledged. saving / problems: per field (pickup_lists, model, reasoning). */
export function useAgentSettings(scope) {
  const client = useQueryClient()
  const key = queryKey(scope, 'agent-settings')
  const id = key.join('\u0000')
  if (!clientQueues.has(client)) clientQueues.set(client, new Map())
  const queues = clientQueues.get(client)
  if (!queues.has(id)) {
    queues.set(id, createSettingsQueue({
      post: (patch, ownership) => (isRouted(scope) ? postAgentSettings(scope, patch, ownership) : Promise.reject(new Error('superseded'))),
      onChange: view => {
        if (view && isRouted(scope)) client.setQueryData(key, { status: 'ok', ...view })
      }
    }))
  }
  const queue = queues.get(id)
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      const since = queue.mark()
      const read = await getAgentSettings(scope)
      if (read?.status !== 'ok') return read
      queue.ack(read, since)
      return { status: 'ok', ...queue.view() }
    },
    enabled: () => isRouted(scope),
    retry: 2,
    retryDelay: 1500,
    staleTime: 30_000
  })
  const [, render] = useState(0)
  const [problems, setProblems] = useState({})
  const data = query.data?.status === 'ok' ? query.data : null

  const finish = (fields, result) => {
    render(n => n + 1)
    if (result.ok) return result
    const kind = result.error ? classifyError(result.problem) : null
    if (kind?.kind === 'superseded' || !isRouted(scope)) return { superseded: true }
    const problem = saveProblem(result.error ? null : result.problem, kind)
    setProblems(current => ({ ...current, ...Object.fromEntries(fields.map(field => [field, problem])) }))
    return { problem }
  }

  const save = async (patch, check, ownership) => {
    const fields = Object.keys(patch)
    setProblems(current => without(current, fields))
    const done = queue.submit({ optimistic: patch, check, ownership })
    render(n => n + 1)
    return finish(fields, await done)
  }

  const chooseModel = async (model, check, ownership) => {
    setProblems(current => without(current, ['model', 'reasoning']))
    const done = queue.submit({
      optimistic: { model },
      check,
      ownership,
      build: ({ acked }) => reasoningPatch(client, scope, null, model, acked)
    })
    render(n => n + 1)
    return finish(['model', 'reasoning'], await done)
  }

  return {
    settings: data,
    loading: query.isPending,
    error: query.isError && classifyError(query.error).kind !== 'superseded' ? saveProblem(null, classifyError(query.error)) : data || query.isPending ? null : query.data ? saveProblem(query.data) : null,
    saving: { pickup_lists: queue.saving('pickup_lists'), model: queue.saving('model'), reasoning: queue.saving('reasoning') },
    problems,
    save,
    chooseModel
  }
}

// Keep the current depth when the newly selected model accepts it. This lookup runs in
// the save queue, after any earlier depth edit and before the model change is sent.
export async function reasoningPatch(client, scope, target, model, acked) {
  const reasoning = acked?.reasoning
  if (!reasoning) return {}
  const next = model ?? defaultModel(client.getQueryData(settingsKey(scope, target, 'model-catalog')))
  if (!next) return {}
  const options = effortsQuery(scope, target, next)
  const answer = await client.fetchQuery(options).catch(() => null)
  const levels = answer?.status === 'ok' && Array.isArray(answer.efforts) ? answer.efforts : null
  return levels && !levels.includes(reasoning) ? { reasoning: null } : {}
}

export function useModelCatalog(scope, enabled, target = null) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: settingsKey(scope, target, 'model-catalog'),
    queryFn: () => getModelCatalog(scope, target),
    enabled: () => enabled && isRouted(scope),
    retry: 1,
    staleTime: 60_000
  })
  const [refreshing, setRefreshing] = useState(false)
  const menu = {
    ownerConnectionId: target?.route?.connectionId ?? scope[0],
    profile: target?.route?.profile ?? scope[1],
    request: modelRequest(scope, target)
  }
  // Hermes' native ModelCatalogMenu shares this connection/profile cache with the composer.
  const nativeKey = ['model-options', menu.profile, 'global', 'owner', menu.ownerConnectionId]
  function prepareMenu() {
    if (!query.data || query.isError) return
    void client.cancelQueries({ queryKey: nativeKey, exact: true }, { revert: false })
    client.setQueryData(nativeKey, query.data)
  }
  /** The host's Refresh models: each provider's list read again. The fresh list never moves a
   *  pick; when the read fails, the next open reads again (as the host does). */
  async function refresh() {
    if (refreshing) return
    setRefreshing(true)
    try {
      const next = await getModelCatalog(scope, target, { refresh: true })
      client.setQueryData(settingsKey(scope, target, 'model-catalog'), next)
      client.setQueryData(nativeKey, next)
    } catch {
      void client.invalidateQueries({ queryKey: ['model-options'] })
      void client.invalidateQueries({ queryKey: settingsKey(scope, target, 'model-catalog') })
    } finally {
      setRefreshing(false)
    }
  }
  return { ...query, menu, prepareMenu, refresh, refreshing }
}

function effortsQuery(scope, target, model) {
  return {
    queryKey: settingsKey(scope, target, 'efforts', model?.provider ?? '', model?.model ?? ''),
    queryFn: () => getEfforts(scope, model, target),
    staleTime: 5 * 60_000
  }
}

/** Unknown levels stay null until the selected Mac answers for this model. */
export function useEfforts(scope, model, enabled, target = null) {
  const query = useQuery({
    ...effortsQuery(scope, target, model),
    enabled: () => enabled && Boolean(model?.model) && isRouted(scope),
    retry: target ? false : 1
  })
  const efforts = !query.isError && query.data?.status === 'ok' ? query.data.efforts : null
  return { efforts, pending: Boolean(model?.model) && query.isPending, failed: query.isError || (query.data && !Array.isArray(efforts)) }
}

const effortsId = (provider, model) => `${provider}\u0000${model}`

/** Every listed model's levels, read in one request for a menu that shows each row's. Returns
 *  (provider, model) => its levels; null when Hermes cannot say or the read failed; undefined
 *  while unanswered or for a model that was not asked about. */
export function useCatalogEfforts(scope, catalog, enabled) {
  const models = useMemo(() => catalogModels(catalog), [catalog])
  const query = useQuery({
    queryKey: queryKey(scope, 'efforts-each', models.map(row => effortsId(row.provider, row.model)).join('\u0001')),
    queryFn: () => postEfforts(scope, models),
    enabled: () => enabled && models.length > 0 && isRouted(scope),
    retry: 1,
    staleTime: 5 * 60_000
  })
  const answered = query.data?.status === 'ok' && Array.isArray(query.data.efforts) && query.data.efforts.length === models.length ? query.data.efforts : null
  const failed = query.isError || Boolean(query.data && !answered)
  const byModel = useMemo(() => new Map(models.map((row, index) => [effortsId(row.provider, row.model), answered ? answered[index] ?? null : null])), [models, answered])
  return (provider, model) => {
    const id = effortsId(provider, model)
    if (!byModel.has(id)) return undefined
    return answered ? byModel.get(id) : failed ? null : undefined
  }
}
