// A role's icon URL, with the initial-letter mark as the plain placeholder when the image
// cannot be loaded. The fallback is kept beside the image and shown by the error handler, so
// the component needs no render state.
import { html } from 'htm/preact'

const showFallback = (event: Event): void => {
  const image = event.currentTarget as HTMLImageElement | null
  const slot = image?.parentElement
  if (!image || !slot) return
  image.style.display = 'none'
  const fallback = slot.querySelector<HTMLElement>('.role-mark')
  if (fallback) fallback.style.display = 'inline-flex'
}

function RoleIcon({ icon, name }: {
  readonly icon: string
  readonly name: string
}): ReturnType<typeof html> {
  return html`<span class="role-icon-slot">
    <img class="role-icon" src=${icon} alt="" aria-hidden="true" onError=${showFallback} />
    <span class="role-mark" aria-hidden="true">${name.slice(0, 1)}</span>
  </span>`
}
export const roleIcon = (props: Parameters<typeof RoleIcon>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleIcon} ...${props} key=${key} />`
