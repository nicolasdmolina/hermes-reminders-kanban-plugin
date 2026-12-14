import { cloneElement, createContext, useContext, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
export { useQuery, useQueryClient } from '@tanstack/react-query'

export const atom = initial => {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}
export const useValue = source => source.get()
export const host = new Proxy({}, { get: (_, key) => globalThis.pickupHost[key] })
export const gatewayActivationEpoch = () => 0
export const randomUuid = () => 'handoff'
export const reasoningEffortLabel = level => level
export const Button = ({ size, variant, ...props }) => <button {...props} />
export const Codicon = () => null
export const Checkbox = () => null
export const Switch = ({ checked, disabled, onCheckedChange, ...props }) => (
  <button {...props} role="switch" aria-checked={checked} disabled={disabled} onClick={() => onCheckedChange(!checked)} />
)
const passthrough = ({ children }) => children
export const Tip = passthrough
// The composer's host pieces (ticket 05): plain stand-ins, and no host strings (English shows).
export const KbdGroup = () => null
export const DisclosureCaret = () => null
export const useI18n = () => ({ t: {} })
export const icons = { Pencil: () => null, SteeringWheel: () => null }
export const composerInputBacking = ''
export const PRIMARY_ICON_BTN = ''
export const Dialog = passthrough
export const DialogContent = passthrough
export const DialogTitle = passthrough
export const Input = passthrough
export const SegmentedControl = passthrough

const Menu = createContext(null)
export function DropdownMenu({ children, open, onOpenChange }) {
  const [own, setOwn] = useState(false)
  return <Menu.Provider value={{ open: open ?? own, set: onOpenChange ?? setOwn }}>{children}</Menu.Provider>
}
export function DropdownMenuTrigger({ children, disabled }) {
  const menu = useContext(Menu)
  return cloneElement(children, { disabled, onClick: () => menu.set(!menu.open) })
}
export function DropdownMenuContent({ children }) {
  return useContext(Menu).open ? <div role="menu">{children}</div> : null
}
export function DropdownMenuItem({ children, onSelect, ...props }) {
  const menu = useContext(Menu)
  return <button {...props} onClick={event => {
    onSelect?.(event)
    if (!event.defaultPrevented) menu.set(false)
  }}>{children}</button>
}
export const DropdownMenuSeparator = () => null
export const Popover = DropdownMenu
export const PopoverContent = DropdownMenuContent
export const PopoverTrigger = DropdownMenuTrigger

export const ModelMenuCloseContext = createContext(null)
export function ModelCatalogMenu({ controller, request, ownerConnectionId, profile, header, footer }) {
  // The native menu uses both profile and connection in its own catalog key and asks its dispatcher.
  const options = useQuery({
    queryKey: ['model-options', profile, 'global', 'owner', ownerConnectionId],
    queryFn: () => request('model.options', { profile, explicit_only: true }),
    staleTime: 60_000
  })
  return <div data-menu-owner={ownerConnectionId} data-menu-profile={profile}>
    {header}
    {options.data?.providers.flatMap(p => p.models.map(m => <button key={m} onClick={() => controller.select(m, p.slug)}>{m}</button>))}
    <button onClick={async () => {
      const model = 'unlisted-custom-model'
      if (await controller.select(model, options.data.providers[0].slug) !== false) host.rememberCustomModel(model)
    }}>Add custom model</button>
    {footer}
  </div>
}
