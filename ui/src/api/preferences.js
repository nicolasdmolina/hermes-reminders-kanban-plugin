// The door to the saved display preferences (lib/preferences.js): one record per Desktop client in
// the host's plugin storage, read once and shared through one atom, so every component that shows
// a preference follows a change at once and a remount (another profile, leaving the page) keeps it.
import { atom, useValue } from '@hermes/plugin-sdk'

import { PREFERENCES_KEY, preferencesReducer, readPreferences } from '../lib/preferences.js'
import { pluginContext } from './client.js'

const $preferences = atom(null)

const current = () => $preferences.get() ?? readPreferences(pluginContext()?.storage?.get(PREFERENCES_KEY, null))

/** [preferences, dispatch(action)]: an action that changes something is saved at once. */
export function usePreferences() {
  const preferences = useValue($preferences) ?? current()
  const dispatch = action => {
    const before = current()
    const next = preferencesReducer(before, action)
    if (next === before) return
    $preferences.set(next)
    pluginContext()?.storage?.set(PREFERENCES_KEY, next)
  }
  return [preferences, dispatch]
}
