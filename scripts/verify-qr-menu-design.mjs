// Real QR presentation and navigation, isolated from Supabase; no production writes.
import { createRequire } from 'node:module'
import { readFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
const root = process.cwd(), local = createRequire(path.join(root, 'package.json'))
const require = process.env.ECCOFOOD_BROWSER_PACKAGE ? createRequire(path.resolve(process.env.ECCOFOOD_BROWSER_PACKAGE)) : local
const { chromium } = require('playwright'), { build } = require('esbuild')
const css = await local('postcss')([local('@tailwindcss/postcss')()]).process(await readFile('app/globals.css', 'utf8'), { from: path.join(root, 'app/globals.css') })
const bundle = await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import View from './components/store/QrMenuView';const root=createRoot(document.getElementById('fixture'));window.renderMenu=props=>root.render(<View {...props}/>);`, loader: 'tsx', resolveDir: root }, outfile: 'fixture.js', bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'image-adapter', setup(b) {
  b.onResolve({ filter: /^next\/image$/ }, () => ({ path: 'image', namespace: 'fixture' }))
  b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ loader: 'jsx', resolveDir: root, contents: `export default function Image({fill,priority,sizes,src,alt,className}){return <img src={src} alt={alt} className={className} style={fill?{position:'absolute',inset:0,width:'100%',height:'100%'}:undefined}/>}` }))
} }] })
const base = { restaurantName: 'Parrilla Burgers', logoUrl: '/restaurants/parrillaburgers/logo-real.png', light: true, locale: 'es', currencyInfo: { code: 'EUR', locale: 'es-ES' },
  categories: [{ id: 'especialidades', name: 'Especialidades de la casa' }, { id: 'bebidas', name: 'Bebidas' }],
  items: [
    { id: 'dish', name: 'Hamburguesa de la casa con champiñones y queso', description: 'Una descripción completa que se puede leer con calma, sin texto superpuesto sobre la fotografía.', price: 12.5, category_id: 'especialidades', featured: true, image_url: '/restaurants/parrillaburgers/products/54-americana.png' },
    ...Array.from({ length: 8 }, (_, i) => ({ id: 'drink' + i, name: i === 0 ? 'Bebida con un nombre largo que debe mostrarse completo' : 'Bebida ' + (i + 1), price: 2.5, category_id: 'bebidas' })),
    { id: 'other', name: 'Producto sin categoría', price: 3 }],
  toppings: Array.from({ length: 6 }, (_, i) => ({ id: 'extra' + i, menu_item_id: 'dish', name: 'Adicional ' + (i + 1), price: i })) }
await mkdir('output/qr-menu', { recursive: true })
const browser = await chromium.launch({ headless: true, executablePath: process.env.ECCOFOOD_BROWSER_EXECUTABLE || undefined })
try {
  for (const width of [320, 390, 768, 1440]) for (const light of [true, false]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' }), page = await context.newPage()
    const errors = []; page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url())
      assert.equal(req.method(), 'GET', 'QR presentation must never write')
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<html class="h-full"><meta name="viewport" content="width=device-width,initial-scale=1"><body class="min-h-full flex flex-col relative overflow-x-hidden"><div class="min-h-full flex flex-col" id="fixture"></div></body></html>' })
      if (url.pathname.startsWith('/restaurants/')) return route.fulfill({ contentType: 'image/png', body: await readFile(path.join(root, 'public', url.pathname)) })
      throw Error('Unexpected request: ' + url.pathname)
    })
    await page.goto('http://localhost:3000/qr-design-fixture')
    await page.addStyleTag({ content: css.css + '\n' + bundle.outputFiles.find(f => f.path.endsWith('.css')).text })
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js')).text })
    await page.evaluate(props => window.renderMenu(props), { ...base, light })
    await page.getByRole('heading', { name: base.restaurantName, exact: true }).waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No horizontal page overflow')
    await page.screenshot({ path: `output/qr-menu/${width}-${light ? 'light' : 'dark'}.png` })
    const navigation = page.getByRole('tablist', { name: 'Secciones' })
    await navigation.getByRole('tab', { name: 'Bebidas', exact: true }).click()
    await page.locator('#cat-bebidas').waitFor()
    assert.equal(await page.locator('article').count(), 8, 'Only the chosen category is rendered')
    assert.equal(await page.locator('#destacados,#cat-especialidades,#cat-otros').count(), 0)
    const top = await page.locator('#cat-bebidas').evaluate(el => el.getBoundingClientRect().top)
    assert(top >= 125, 'Section title must not be hidden by sticky navigation')
    assert.equal(await page.locator('header').evaluate(el => el.getBoundingClientRect().top), 0, 'Restaurant header stays visible')
    assert(await navigation.evaluate(el => el.getBoundingClientRect().top >= document.querySelector('header').getBoundingClientRect().bottom - 1 && el.getBoundingClientRect().top < innerHeight), 'Categories stay visible below the header, including short categories')
    await navigation.getByRole('tab', { name: 'Especialidades de la casa', exact: true }).click()
    await page.locator('#cat-especialidades').waitFor()
    assert.equal(await page.locator('article').count(), 1)
    await page.locator('#cat-especialidades summary').click()
    assert.equal(await page.locator('#cat-especialidades details[open] li').count(), 6, 'All extras remain accessible')
    await navigation.getByRole('tab', { name: 'Especialidades de la casa', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    await page.locator('#cat-bebidas').waitFor()
    assert.equal(await navigation.getByRole('tab', { name: 'Bebidas', exact: true }).getAttribute('aria-selected'), 'true')
    await page.keyboard.press('Home')
    await page.locator('#destacados').waitFor()
    await page.evaluate(props => window.renderMenu(props), { ...base, light, logoUrl: null, heroImageUrl: null, items: base.items.map(item => ({ ...item, image_url: null, featured: false })) })
    await page.waitForFunction(() => !document.querySelector('main img'))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Text-only menu must fit')
    await page.evaluate(props => window.renderMenu(props), { ...base, light, items: [], categories: [] })
    await page.getByRole('heading', { name: 'Nuestra carta, muy pronto' }).waitFor()
    assert.equal(await page.getByRole('tablist').count(), 0)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, theme: light ? 'light' : 'dark', navigation: true, oneCategoryOnly: true, fullText: true, allExtras: true, noPhotos: true, emptyMenu: true, writes: 0 }))
    await context.close()
  }
} finally { await browser.close() }
