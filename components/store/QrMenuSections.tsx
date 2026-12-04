'use client'

import { useRef, useState, type ReactNode, type KeyboardEvent } from 'react'
import styles from './QrMenuView.module.css'

type Section = { id: string; label: string; content: ReactNode }

export default function QrMenuSections({ sections, label, empty }: { sections: Section[]; label: string; empty: ReactNode }) {
  const [selected, setSelected] = useState(sections[0]?.id || '')
  const nav = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const active = sections.find(section => section.id === selected) || sections[0]

  function choose(id: string) {
    setSelected(id)
    requestAnimationFrame(() => {
      const button = nav.current?.querySelector<HTMLButtonElement>(`[id="qr-tab-${id}"]`)
      const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
      if (button && nav.current) nav.current.scrollTo({ left: button.offsetLeft - nav.current.offsetLeft - (nav.current.clientWidth - button.clientWidth) / 2, behavior })
      panel.current?.scrollIntoView({ block: 'start', behavior })
    })
  }

  function keyboard(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % sections.length
    else if (event.key === 'ArrowLeft') next = (index + sections.length - 1) % sections.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = sections.length - 1
    else return
    event.preventDefault()
    nav.current?.querySelector<HTMLButtonElement>(`[id="qr-tab-${sections[next].id}"]`)?.focus({ preventScroll: true })
    choose(sections[next].id)
  }

  return <>
    {active && <div className={styles.categoryBar}>
      <div ref={nav} role="tablist" aria-label={label} className={styles.categoryNav}>
        {sections.map((section, index) => <button key={section.id} id={`qr-tab-${section.id}`} type="button" role="tab"
          aria-selected={section.id === active.id} aria-controls="qr-category-panel" tabIndex={section.id === active.id ? 0 : -1}
          onClick={() => choose(section.id)} onKeyDown={event => keyboard(event, index)}>{section.label}</button>)}
      </div>
    </div>}
    <div id="carta-contenido" className={styles.content}>
      {active ? <div ref={panel} id="qr-category-panel" className={styles.categoryPanel} role="tabpanel" aria-labelledby={`qr-tab-${active.id}`}>
        {active.content}
      </div> : empty}
    </div>
  </>
}
