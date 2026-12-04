import Image from 'next/image'
import type { MenuItem } from '@/lib/types'
import { formatPriceWithCurrency } from '@/lib/currency'
import { translate, type Locale } from '@/lib/i18n'
import LanguageSwitcher from '@/components/LanguageSwitcher'
import QrCategoryNav from './QrCategoryNav'
import styles from './QrMenuView.module.css'

export type QrTopping = { id: string; menu_item_id: string; name: string; price: number }
export interface QrMenuViewProps {
  restaurantName: string
  logoUrl?: string | null
  heroImageUrl?: string | null
  light: boolean
  locale: Locale
  currencyInfo: { code: string; locale: string }
  categories: { id: string; name: string }[]
  items: MenuItem[]
  toppings: QrTopping[]
}

export default function QrMenuView({ restaurantName, logoUrl, heroImageUrl, light, locale, currencyInfo, categories, items, toppings }: QrMenuViewProps) {
  const tr = (key: string) => translate(locale, key)
  const featured = items.filter(item => item.featured)
  const byCategory = new Map<string, MenuItem[]>()
  items.forEach(item => {
    if (!item.category_id) return
    const group = byCategory.get(item.category_id) || []
    group.push(item)
    byCategory.set(item.category_id, group)
  })
  const sections = categories.map(category => ({ ...category, items: byCategory.get(category.id) || [] }))
  const otherItems = items.filter(item => !item.category_id)
  if (otherItems.length) sections.push({ id: 'otros', name: tr('qr.otherProducts'), items: otherItems })
  const extras = new Map<string, QrTopping[]>()
  toppings.forEach(topping => extras.set(topping.menu_item_id, [...(extras.get(topping.menu_item_id) || []), topping]))
  const cover = heroImageUrl || featured.find(item => item.image_url)?.image_url || items.find(item => item.image_url)?.image_url
  const colors = light
    ? { ink: '#29271f', paper: '#f8f6f0', line: '#d8d1c1' }
    : { ink: '#f3eee2', paper: '#171c19', line: '#41473e' }

  const renderItem = (item: MenuItem, spotlight = false) => (
    <article key={item.id} className={`${styles.dish} ${spotlight ? styles.spotlight : ''}`}>
      {item.image_url && <div className={styles.dishPhoto}>
        <Image src={item.image_url} alt={item.name} fill sizes={spotlight ? '(max-width: 640px) 85vw, 460px' : '(max-width: 640px) 88px, 112px'} className={styles.photo} />
      </div>}
      <div className={styles.dishBody}>
        {spotlight && <p className={styles.eyebrow}>{tr('qr.recommended')}</p>}
        <div className={styles.dishHeading}>
          <h3>{item.name}</h3>
          <span className={styles.price}>{formatPriceWithCurrency(item.price, currencyInfo.code, currencyInfo.locale)}</span>
        </div>
        {item.description && <p className={styles.description}>{item.description}</p>}
        {(extras.get(item.id)?.length || 0) > 0 && <details className={styles.extras}>
          <summary>{tr('qr.extras')} <span aria-hidden="true">+</span></summary>
          <ul>{extras.get(item.id)!.map(topping => <li key={topping.id}>
            <span>{topping.name}</span>
            <span>{Number(topping.price) > 0 ? `+${formatPriceWithCurrency(Number(topping.price), currencyInfo.code, currencyInfo.locale)}` : tr('qr.included')}</span>
          </li>)}</ul>
        </details>}
      </div>
    </article>
  )

  return (
    <main className={styles.menu} data-theme={light ? 'light' : 'dark'} lang={locale}>
      <a href="#carta-contenido" className={styles.skip}>{tr('qr.skip')}</a>
      <header className={styles.masthead}>
        <a href="#inicio" className={styles.identity}>
          {logoUrl ? <span className={styles.logo}><Image src={logoUrl} alt="" fill sizes="44px" className={styles.logoImage} priority /></span>
            : <span className={styles.monogram} aria-hidden="true">{restaurantName.charAt(0)}</span>}
          <span>{restaurantName}</span>
        </a>
        <LanguageSwitcher compact reloadOnChange className={styles.language} />
      </header>

      <section id="inicio" className={`${styles.hero} ${!cover ? styles.heroWithoutPhoto : ''}`}>
        <div className={styles.heroCopy}>
          <p className={styles.eyebrow}><span className={styles.rule} />{tr('qr.digitalMenu')}</p>
          <h1>{restaurantName}</h1>
          <p className={styles.heroSubtitle}>{tr('qr.welcome')}</p>
          <a href="#carta-contenido" className={styles.explore}>{tr('qr.explore')} <span aria-hidden="true">↓</span></a>
          <div className={styles.heroSignature}><span aria-hidden="true">✧</span><span>{tr('qr.tableMenu')}</span><span aria-hidden="true">✧</span></div>
        </div>
        {cover && <div className={styles.heroPhoto}>
          <Image src={cover} alt="" fill priority sizes="(max-width: 700px) 100vw, 55vw" className={styles.photo} />
          <span className={styles.photoCorner} aria-hidden="true" />
        </div>}
      </section>

      {(sections.length > 0 || featured.length > 0) && <div className={styles.categoryBar}>
        <QrCategoryNav categories={sections} showFeatured={featured.length > 0} featuredLabel={tr('qr.selection')}
          activeColor={colors.ink} activeTextColor={colors.paper} inactiveColor="transparent"
          inactiveTextColor={colors.ink} borderColor={colors.line} className={styles.categoryNav} ariaLabel={tr('qr.sections')} />
      </div>}

      <div id="carta-contenido" className={styles.content}>
        {featured.length > 0 && <section id="destacados" className={styles.section} aria-labelledby="titulo-destacados">
          <div className={styles.sectionHeading}>
            <div><p className={styles.eyebrow}>{tr('qr.recommended')}</p><h2 id="titulo-destacados">{tr('qr.selection')}</h2></div>
            <span className={styles.sectionOrnament} aria-hidden="true">✧</span>
          </div>
          <div className={styles.featuredTrack}>{featured.map(item => renderItem(item, true))}</div>
        </section>}

        {sections.map((section, index) => <section id={`cat-${section.id}`} key={section.id} className={styles.section} aria-labelledby={`titulo-${section.id}`}>
          <div className={styles.sectionHeading}>
            <div className={styles.sectionTitle}><span className={styles.sectionNumber} aria-hidden="true">{String(index + 1).padStart(2, '0')}</span><h2 id={`titulo-${section.id}`}>{section.name}</h2></div>
            <span className={styles.sectionOrnament} aria-hidden="true">✧</span>
          </div>
          <div className={styles.dishList}>{section.items.map(item => renderItem(item))}</div>
        </section>)}

        {items.length === 0 && <div className={styles.empty}><span aria-hidden="true">✧</span><h2>{tr('qr.empty')}</h2><p>{tr('qr.emptyHelp')}</p></div>}
      </div>

      <footer className={styles.footer}>
        <span className={styles.footerMark} aria-hidden="true">✧</span>
        <p>{restaurantName}</p>
        <span className={styles.eyebrow}>{tr('qr.thankYou')}</span>
        <a href="#inicio">{tr('qr.backToTop')} ↑</a>
      </footer>
    </main>
  )
}
