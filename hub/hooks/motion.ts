// Small moving pictures. Each is a plain SVG drawn as an image, so its source must stay the same
// between redraws or the motion starts over. What it rests on is its final state: with less motion
// asked for, every animation is dropped and that is what shows.

export const BLUE = '#5f9bd1'
export const NEON_GREEN = '#39ff14'
export const GREEN = '#6aa36f'
export const GREY = '#8c8c8c'
export const RED = '#d5483f'

const svg = (w: number, h: number, css: string, body: string, more = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${more}><style>${css}@media (prefers-reduced-motion:reduce){*{animation:none!important}}</style>${body}</svg>`

const EASE = 'cubic-bezier(.2,.8,.2,1)'
const centred = 'transform-box:fill-box;transform-origin:center;'

export type Mark = 'working' | 'needs' | 'sending' | 'ready' | 'error' | 'done' | 'now'

/** A 12 px mark: the state of a session, a step or a message. `order` staggers a list. */
export function mark(kind: Mark, order = 0): string {
  const pulse = (color: string, seconds: number) => svg(12, 12,
    `.r{${centred}opacity:0;animation:r ${seconds}s ease-out infinite}@keyframes r{0%{transform:scale(.9);opacity:.75}70%,100%{transform:scale(2);opacity:0}}`,
    `<circle class="r" cx="6" cy="6" r="3" fill="${color}"/><circle cx="6" cy="6" r="3" fill="${color}"/>`)
  switch (kind) {
    case 'working': return pulse(BLUE, 1.8)
    case 'needs': return pulse(NEON_GREEN, 2.6)
    case 'error': return svg(12, 12, '', `<circle cx="6" cy="6" r="3" fill="${RED}"/>`)
    case 'sending': return svg(12, 12,
      'g{transform-origin:6px 6px;animation:s .9s linear infinite}@keyframes s{to{transform:rotate(360deg)}}',
      `<circle cx="6" cy="6" r="4" fill="none" stroke="#888" stroke-opacity=".3" stroke-width="1.5"/><g><path d="M6 2a4 4 0 0 1 4 4" fill="none" stroke="${BLUE}" stroke-width="1.5" stroke-linecap="round"/></g>`)
    case 'done': return svg(12, 12,
      `path{animation:d .35s ${order * 60 + 80}ms ${EASE} both}@keyframes d{from{stroke-dashoffset:12}to{stroke-dashoffset:0}}`,
      `<path d="M2.5 6.5 5 9l4.5-5.5" fill="none" stroke="${GREEN}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="12"/>`)
    case 'now': return svg(12, 12, '', `<circle cx="6" cy="6" r="3" fill="${BLUE}"/>`)
    case 'ready': return svg(12, 12, '', `<circle cx="6" cy="6" r="2.75" fill="none" stroke="${GREY}" stroke-width="1.25"/>`)
  }
}

/** Three dots while Opus writes. */
export const typing = svg(26, 10,
  'circle{animation:t 1.2s ease-in-out infinite}circle:nth-of-type(2){animation-delay:.15s}circle:nth-of-type(3){animation-delay:.3s}@keyframes t{0%,60%,100%{transform:translateY(0);opacity:.45}30%{transform:translateY(-3px);opacity:1}}',
  [4, 13, 22].map(x => `<circle cx="${x}" cy="6" r="2.25" fill="${GREY}"/>`).join(''))

/** The line under a title: steps done, with a light running along it while work goes on. */
export function track(from: number, to: number, color: string, isRunning: boolean, n: number): string {
  return svg(1000, 2,
    `.f{animation:m .8s ${EASE} both}@keyframes m{from{width:${from * 10}px}}.l{animation:l 2.4s ease-in-out infinite}@keyframes l{from{transform:translateX(-220px)}to{transform:translateX(1000px)}}@media (prefers-reduced-motion:reduce){.l{display:none}}`,
    `<defs><linearGradient id="g"><stop offset="0" stop-color="${color}" stop-opacity="0"/><stop offset=".5" stop-color="${color}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><rect width="1000" height="2" fill="#888" fill-opacity=".22"/><rect class="f" width="${to * 10}" height="2" fill="${color}"/>${isRunning ? '<rect class="l" width="220" height="2" fill="url(#g)"/>' : ''}`,
    `id="t${n}" preserveAspectRatio="none"`)
}

// What each meter showed before, so a redraw with the same value is the same picture.
const shown = new Map<string, { from: number; to: number }>()
export function moved(key: string, to: number): { from: number; to: number } {
  const last = shown.get(key)
  if (last?.to === to) return last
  const next = { from: last?.to ?? 0, to }
  shown.set(key, next)
  return next
}
