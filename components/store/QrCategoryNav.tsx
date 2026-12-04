'use client'

import { useEffect, useRef, useState } from 'react'

interface Category {
  id: string
  name: string
}

interface QrCategoryNavProps {
  categories: Category[]
  showFeatured: boolean
  featuredLabel: string
  activeColor: string
  activeTextColor: string
  inactiveColor: string
  inactiveTextColor: string
  borderColor: string
  className?: string
  ariaLabel?: string
}

export default function QrCategoryNav({
  categories,
  showFeatured,
  featuredLabel,
  activeColor,
  activeTextColor,
  inactiveColor,
  inactiveTextColor,
  borderColor,
  className = '',
  ariaLabel,
}: QrCategoryNavProps) {
  const [activeId, setActiveId] = useState(showFeatured ? 'destacados' : categories[0]?.id || '')
  const navRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const syncFromHash = () => {
      const hash = window.location.hash.replace('#', '')
      if (hash === 'destacados') {
        setActiveId('destacados')
        return
      }
      if (hash.startsWith('cat-')) {
        setActiveId(hash.replace('cat-', ''))
        return
      }
      setActiveId(showFeatured ? 'destacados' : categories[0]?.id || '')
    }

    syncFromHash()
    window.addEventListener('hashchange', syncFromHash)
    return () => window.removeEventListener('hashchange', syncFromHash)
  }, [categories, showFeatured])

  useEffect(() => {
    const sectionIds = [
      ...(showFeatured ? ['destacados'] : []),
      ...categories.map(category => `cat-${category.id}`),
    ]
    const sections = sectionIds
      .map(id => document.getElementById(id))
      .filter((section): section is HTMLElement => Boolean(section))

    if (!sections.length) return

    let frame = 0
    const headerOffset = 132

    const updateFromScroll = () => {
      frame = 0
      let current = sections[0]

      for (const section of sections) {
        const rect = section.getBoundingClientRect()
        if (rect.top <= headerOffset) current = section
        if (rect.top > headerOffset) break
      }

      if (!current?.id) return
      setActiveId(current.id === 'destacados' ? 'destacados' : current.id.replace('cat-', ''))
    }

    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(updateFromScroll)
    }

    updateFromScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)

    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [categories, showFeatured])

  useEffect(() => {
    const activeChip = navRef.current?.querySelector(`[data-chip-id="${activeId}"]`) as HTMLElement | null
    const nav = navRef.current
    if (nav && activeChip) nav.scrollTo({
      left: activeChip.offsetLeft - nav.offsetLeft - (nav.clientWidth - activeChip.clientWidth) / 2,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }, [activeId])

  const chipStyle = (id: string) => {
    const active = activeId === id
    return {
      backgroundColor: active ? activeColor : inactiveColor,
      borderColor: active ? activeColor : borderColor,
      color: active ? activeTextColor : inactiveTextColor,
    }
  }

  return (
    <nav ref={navRef} aria-label={ariaLabel} className={`mx-auto flex max-w-3xl snap-x gap-2 overflow-x-auto px-3 pb-3 scrollbar-hide sm:px-4 ${className}`}>
      {showFeatured && (
        <a
          data-chip-id="destacados"
          href="#destacados"
          aria-current={activeId === 'destacados' ? 'location' : undefined}
          onClick={() => setActiveId('destacados')}
          className="h-10 flex-shrink-0 snap-start rounded-full border px-4 py-2.5 text-xs font-black shadow-sm transition active:scale-[0.98] sm:px-5"
          style={chipStyle('destacados')}
        >
          {featuredLabel}
        </a>
      )}
      {categories.map(category => (
        <a
          key={category.id}
          data-chip-id={category.id}
          href={`#cat-${category.id}`}
          aria-current={activeId === category.id ? 'location' : undefined}
          onClick={() => setActiveId(category.id)}
          className="h-10 flex-shrink-0 snap-start rounded-full border px-4 py-2.5 text-xs font-black shadow-sm transition active:scale-[0.98] sm:px-5"
          style={chipStyle(category.id)}
        >
          {category.name}
        </a>
      ))}
    </nav>
  )
}
