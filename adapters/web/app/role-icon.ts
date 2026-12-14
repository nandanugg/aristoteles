// A role's icon URL, with the initial-letter mark as the plain placeholder when the image
// cannot be loaded. Both handlers keep the fallback beside the image, so a reloaded URL can
// restore the image and hide the mark on the same card.
import { html } from 'htm/preact'

const showFallback = (event: Event): void => {
  const image = event.currentTarget as HTMLImageElement | null
  const slot = image?.parentElement
  if (!image || !slot) return
  image.style.display = 'none'
  const fallback = slot.querySelector<HTMLElement>('.role-mark')
  if (fallback) fallback.style.display = 'inline-flex'
}

const showImage = (event: Event): void => {
  const image = event.currentTarget as HTMLImageElement | null
  const slot = image?.parentElement
  if (!image || !slot) return
  image.style.removeProperty('display')
  const fallback = slot.querySelector<HTMLElement>('.role-mark')
  if (fallback) fallback.style.display = 'none'
}

function RoleIcon({ icon, name }: {
  readonly icon: string
  readonly name: string
}): ReturnType<typeof html> {
  return html`<span class="role-icon-slot">
    <img class="role-icon" src=${icon} alt="" aria-hidden="true" onError=${showFallback} onLoad=${showImage} />
    <span class="role-mark" aria-hidden="true">${name.slice(0, 1)}</span>
  </span>`
}
export const roleIcon = (props: Parameters<typeof RoleIcon>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleIcon} ...${props} key=${key} />`
