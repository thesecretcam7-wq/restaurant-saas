'use client'

import './inventory.css'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Plus, RefreshCw, Search, Keyboard, PackagePlus, ClipboardCheck, MoreHorizontal, ArrowDownToLine } from 'lucide-react'
import { InventoryItemForm } from './InventoryItemForm'
import { InventoryMovementForm } from './InventoryMovementForm'
import { InventoryHistory } from './InventoryHistory'
import { InventorySaleLinks } from './InventorySaleLinks'
import { InventoryProductEntry } from './InventoryProductEntry'
import { TextKeyboard } from './TextKeyboard'
import { getCurrencyByCountry } from '@/lib/currency'
import { inventoryStatus, normalizeInventoryItem, reorderQuantity, unitLabel, type InventoryItem, type ManualMovement } from '@/lib/inventory-workflow'
import { pendingInventoryCommand, type InventoryCommand } from '@/lib/inventory-client'

type Filter = 'tracked' | 'all' | 'reorder' | 'setup' | 'available'
const statuses={setup:'Por preparar',empty:'Agotado',low:'Reponer',ok:'Disponible'}
const priority={empty:0,low:1,ok:2,setup:3}
export function InventoryManager({tenantId,tenantSlug}:{tenantId:string;tenantSlug?:string}) {
  const [items,setItems]=useState<InventoryItem[]>([]),[loaded,setLoaded]=useState(false),[refreshing,setRefreshing]=useState(false)
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[country,setCountry]=useState('ES')
  const [search,setSearch]=useState(''),[filter,setFilter]=useState<Filter>('tracked'),[page,setPage]=useState(0)
  const [advanced,setAdvanced]=useState(false),[entry,setEntry]=useState<{item?:InventoryItem}|null>(null)
  const [searchKeyboard,setSearchKeyboard]=useState(false),[moreId,setMoreId]=useState<string|null>(null)
  const [editor,setEditor]=useState<'new'|InventoryItem|null>(null)
  const [setupNext,setSetupNext]=useState<{id:string;type:ManualMovement}|null>(null)
  const [movement,setMovement]=useState<{id:string;type:ManualMovement}|null>(null),[history,setHistory]=useState<InventoryItem|null>(null)
  const [pending,setPending]=useState<InventoryCommand|null>(null)
  const [linking,setLinking]=useState<InventoryItem|null>(null)
  const controller=useRef<AbortController|null>(null)
  const lastRequested=useRef(0)
  const load=useCallback(async () => {
    controller.current?.abort();const request=new AbortController();controller.current=request
    lastRequested.current=Date.now();setRefreshing(true);setError('');setMessage('')
    try {
      const response=await fetch('/api/inventory?tenantId='+tenantId+'&includeDetails=true',{credentials:'include',cache:'no-store',
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(10000)])})
      const data=await response.json()
      if(!response.ok||!Array.isArray(data.inventory))throw Error(data.error || 'No se pudo cargar el inventario.')
      if(request.signal.aborted)return
      setItems(data.inventory.map(normalizeInventoryItem));setCountry(data.country || 'ES');setLoaded(true)
    }catch(error){if(!request.signal.aborted)setError((error as Error).message)}
    finally{if(!request.signal.aborted)setRefreshing(false)}
  },[tenantId])
  useEffect(()=>{
    setItems([]);setLoaded(false);setFilter('tracked');setAdvanced(false);setEntry(null);setPage(0);setSearch('');setEditor(null);setMovement(null);setHistory(null);setLinking(null)
    setPending(pendingInventoryCommand(tenantId));void load()
    const storage=()=>setPending(pendingInventoryCommand(tenantId))
    window.addEventListener('storage',storage)
    return()=>{controller.current?.abort();window.removeEventListener('storage',storage)}
  },[tenantId,load])
  useEffect(()=>{
    const refresh=()=>{
      if(document.hidden||navigator.onLine===false||editor||movement||history||linking||entry||Date.now()-lastRequested.current<30000)return
      void load()
    }
    window.addEventListener('focus',refresh);window.addEventListener('online',refresh);document.addEventListener('visibilitychange',refresh)
    return()=>{window.removeEventListener('focus',refresh);window.removeEventListener('online',refresh);document.removeEventListener('visibilitychange',refresh)}
  },[editor,movement,history,linking,entry,load])
  const currency=getCurrencyByCountry(country)
  const money=(value:number)=>value.toLocaleString(currency.locale,{style:'currency',currency:currency.code})
  const fmt=(value:number)=>value.toLocaleString('es-ES',{maximumFractionDigits:3})
  const grouped=useMemo(()=>({
    tracked:items.filter(item=>item.sale_links?.length),
    reorder:items.filter(item=>['empty','low'].includes(inventoryStatus(item))),
    setup:items.filter(item=>inventoryStatus(item)==='setup'),
    available:items.filter(item=>item.current_stock>0),
    value:items.reduce((sum,item)=>sum+item.current_stock*item.cost_per_unit,0),
  }),[items])
  const visible=useMemo(()=>{
    const query=search.trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    return items.filter(item=>{
      const status=inventoryStatus(item)
      if(filter==='tracked'&&!item.sale_links?.length)return false
      if(filter==='reorder'&&!['empty','low'].includes(status))return false
      if(filter==='setup'&&status!=='setup')return false
      if(filter==='available'&&item.current_stock<=0)return false
      return [item.product_name,item.sku,item.supplier].some(text=>String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().includes(query))
    }).sort((a,b)=>priority[inventoryStatus(a)]-priority[inventoryStatus(b)] || a.product_name.localeCompare(b.product_name,'es'))
  },[items,search,filter])
  const currentPage=Math.min(page,Math.max(0,Math.ceil(visible.length/24)-1))
  const pageItems=visible.slice(currentPage*24,currentPage*24+24)
  function chooseFilter(next:Filter){setFilter(next);setPage(0)}
  function saved(item:InventoryItem) {
    controller.current?.abort();setRefreshing(false)
    setItems(previous=>{
      const existing=previous.find(row=>row.id===item.id)
      return existing?previous.map(row=>row.id===item.id?normalizeInventoryItem({...row,...item}):row):[...previous,normalizeInventoryItem(item)]
    })
    setEditor(null);setEntry(null);setPending(pendingInventoryCommand(tenantId))
    if (setupNext?.id===item.id) {setMovement(setupNext);setSetupNext(null);setMessage('Unidad guardada. Indica ahora la cantidad.')}
    else {setMovement(null);setMessage('Guardado. Las existencias ya están actualizadas.')}
  }
  function updatePending(value:InventoryCommand|null) {setPending(value || pendingInventoryCommand(tenantId))}
  function restorePending() {
    if(!pending)return
    if(pending.kind==='product')setEntry({})
    else if(pending.kind==='create')setEditor('new')
    else setMovement({id:pending.itemId!,type:pending.body.movementType})
  }
  function act(item:InventoryItem,type:ManualMovement) {
    setMoreId(null);setMessage('')
    if(inventoryStatus(item)==='setup') {setSetupNext({id:item.id,type});setEditor(item)}
    else setMovement({id:item.id,type})
  }
  const movementItem=movement?(items.find(item=>item.id===movement.id) || normalizeInventoryItem({id:movement.id,product_name:'Operación pendiente',current_stock:pending?.body.expectedStock || 0})):null
  async function copyShoppingList() {
    try {
      await navigator.clipboard.writeText(['Lista de reposición',...grouped.reorder.map(item=>item.product_name+': quedan '+fmt(item.current_stock)+' '+unitLabel(item.unit)+(reorderQuantity(item)>0?' · reponer '+fmt(reorderQuantity(item))+' '+unitLabel(item.unit):' · elegir cantidad'))].join('\n'))
      setMessage('Lista de reposición copiada.')
    }catch {setMessage('No se pudo copiar. Puedes consultar la lista con el filtro «Reponer».')}
  }
  return <div className="inventory-workspace">
    <div className="inventory-toolbar"><div><p className="inventory-kicker">Tus productos y sus existencias</p><p className="inventory-help">Añade unidades. Cada venta cobrada las descuenta automáticamente.</p></div><div className="inventory-toolbar-actions">
      <button className="admin-button-ghost" disabled={refreshing} onClick={()=>void load()}><RefreshCw size={17} className={refreshing?'animate-spin':''}/>{refreshing?'Actualizando…':'Actualizar'}</button>
      <button className="admin-button-primary" disabled={Boolean(pending)} onClick={()=>{setMessage('');setEntry({})}}><Plus size={18}/>Añadir unidades</button>
    </div></div>
    {error&&<div className="inventory-error" role="alert">{error} <button className="admin-button-ghost" disabled={refreshing} onClick={()=>void load()}>Reintentar</button>{loaded&&<small>Se conserva la última información cargada.</small>}</div>}
    {message&&<p className="inventory-success" role="status">{message}</p>}
    {pending&&<div className="inventory-notice" role="status"><strong>Hay una operación pendiente de confirmar.</strong><p>Comprueba esta solicitud antes de registrar otro cambio de existencias.</p><button className="admin-button-primary" onClick={restorePending}>Comprobar operación pendiente</button></div>}
    {loaded&&<>
      <div className="inventory-simple-summary"><span>{grouped.tracked.length} producto{grouped.tracked.length===1?'':'s'} con descuento automático</span><button className="admin-button-ghost" aria-expanded={advanced} onClick={()=>{setAdvanced(value=>!value);chooseFilter(advanced?'tracked':'all')}}><MoreHorizontal size={18}/>{advanced?'Volver a vista sencilla':'Más opciones'}</button></div>
      {advanced&&<><div className="inventory-metrics">
        <button aria-pressed={filter==='all'} onClick={()=>chooseFilter('all')}><span>Artículos</span><strong>{items.length}</strong><small>Todo el inventario</small></button>
        <button aria-pressed={filter==='reorder'} className="inventory-reorder-metric" onClick={()=>chooseFilter('reorder')}><span>Para reponer</span><strong>{grouped.reorder.length}</strong><small>Agotados o bajo el mínimo</small></button>
        <button aria-pressed={filter==='setup'} onClick={()=>chooseFilter('setup')}><span>Por preparar</span><strong>{grouped.setup.length}</strong><small>Revisa unidad y cantidad</small></button>
        <div><span>Valor de existencias</span><strong>{money(grouped.value)}</strong><small>Según el coste registrado</small></div>
      </div>
      <button className="admin-button-ghost inventory-extra-create" disabled={Boolean(pending)} onClick={()=>{setMessage('');setEditor('new')}}><Plus size={18}/>Nuevo artículo de almacén</button>
      {grouped.setup.length>0&&<div className="inventory-guidance"><ClipboardCheck size={22}/><div><strong>Ingredientes y otros artículos</strong><p>Para las bebidas y productos por unidades, usa «Añadir unidades». Aquí puedes contar ingredientes, definir otras medidas y revisar artículos sin preparar.</p></div><button className="admin-button-ghost" onClick={()=>chooseFilter('setup')}>Ver por preparar</button></div>}</>}
      <section className="admin-panel inventory-list-panel" aria-label="Artículos del inventario">
        <div className="inventory-list-controls"><div className="inventory-search"><Search size={18}/><input aria-label="Buscar artículo" placeholder="Buscar nombre, código o proveedor" value={search} onChange={event=>{setSearch(event.target.value);setPage(0)}}/><button className="inventory-icon-button" aria-label="Teclado de búsqueda" onClick={()=>setSearchKeyboard(true)}><Keyboard size={19}/></button></div>
          {advanced&&<div className="inventory-filters">{([['all','Todos'],['tracked','Descuento automático'],['reorder','Reponer'],['available','Con existencias'],['setup','Por preparar']] as const).map(([value,label])=><button key={value} aria-pressed={filter===value} onClick={()=>chooseFilter(value)}>{label}</button>)}</div>}
        </div>
        <div className="inventory-list-caption"><p>{visible.length} artículo{visible.length===1?'':'s'}{search?' encontrados':''}</p>{filter==='reorder'&&grouped.reorder.length>0&&<button className="admin-button-ghost" onClick={()=>void copyShoppingList()}><ArrowDownToLine size={16}/>Copiar lista de compra</button>}</div>
        {!visible.length&&<div className="inventory-empty"><PackagePlus size={32}/><h3>{filter==='tracked'&&!search?'Empieza por un producto':'No hay artículos en esta vista'}</h3><p>{filter==='tracked'&&!search?'Pulsa «Añadir unidades», elige un producto ya creado e indica la cantidad. El descuento al vender quedará listo.':'Prueba otro nombre o consulta «Más opciones».'}</p></div>}
        {pageItems.map(item=>{
          const status=inventoryStatus(item),suggestion=reorderQuantity(item)
          return <article key={item.id} className="inventory-row" aria-label={item.product_name}>
            <div className="inventory-row-name"><h3>{item.product_name}</h3><p>{item.sale_links?.length?'Se descuenta al cobrar':item.recipe_count?'Usado en '+item.recipe_count+' receta(s)':item.supplier || item.sku || 'Sin descuento automático'}</p>
            </div>
            <div className="inventory-row-stock"><strong>{fmt(item.current_stock)} <small>{unitLabel(item.unit)}</small></strong><span className={'inventory-badge inventory-badge-'+status}>{item.current_stock<0?'Revisar recuento':statuses[status]}</span></div>
            <div className="inventory-row-target">{advanced&&<><span>Mínimo {fmt(item.min_stock)} {unitLabel(item.unit)}</span>{['low','empty'].includes(status)&&suggestion>0?<b>Reponer {fmt(suggestion)} {unitLabel(item.unit)}</b>:<small>{item.cost_per_unit>0?money(item.current_stock*item.cost_per_unit)+' en existencias':status==='setup'?'Pendiente del primer recuento':'Coste sin indicar'}</small>}</>}</div>
            <div className="inventory-row-actions">{advanced?<><button disabled={Boolean(pending)} onClick={()=>act(item,'purchase')}><PackagePlus size={17}/>Recibir</button><button disabled={Boolean(pending)} onClick={()=>act(item,'adjustment')}><ClipboardCheck size={17}/>Contar</button></>:<button disabled={Boolean(pending)} onClick={()=>{setMessage('');setEntry({item})}}><PackagePlus size={17}/>Añadir unidades</button>}<button aria-label={'Más opciones para '+item.product_name} aria-expanded={moreId===item.id} onClick={()=>setMoreId(previous=>previous===item.id?null:item.id)}><MoreHorizontal size={20}/></button></div>
            {moreId===item.id&&<div className="inventory-row-more"><button disabled={Boolean(pending)} onClick={()=>act(item,'adjustment')}>Corregir cantidad actual</button><button onClick={()=>{setHistory(item);setMoreId(null)}}>Historial</button><button disabled={Boolean(pending)} onClick={()=>{setEditor(item);setMoreId(null)}}>Datos del artículo</button><button disabled={Boolean(pending)} onClick={()=>act(item,'damage')}>Registrar merma</button><button disabled={Boolean(pending)||!item.unit} onClick={()=>{setLinking(item);setMoreId(null)}}>{item.sale_links?.length?'Descuento TPV activo · Ver vínculo':'Vincular al TPV'}</button>{tenantSlug&&<a href={'/'+tenantSlug+'/admin/productos'}>Configurar recetas en Productos</a>}</div>}
          </article>
        })}
        {visible.length>24&&<nav className="inventory-pagination" aria-label="Páginas de inventario"><button className="admin-button-ghost" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>Anterior</button><span>Página {currentPage+1} de {Math.ceil(visible.length/24)}</span><button className="admin-button-ghost" disabled={(currentPage+1)*24>=visible.length} onClick={()=>setPage(currentPage+1)}>Siguiente</button></nav>}
      </section>
      <p className="inventory-help inventory-bottom-note">«Añadir unidades» suma mercancía a la que ya tienes. Para corregir lo que hay físicamente, usa «Más opciones» del producto → «Corregir cantidad actual».</p>
    </>}
    {!loaded&&refreshing&&<div className="inventory-empty" role="status">Cargando inventario…</div>}
    {editor&&<InventoryItemForm key={editor==='new'?'new':editor.id} tenantId={tenantId} item={editor==='new'?undefined:editor} nextActionLabel={setupNext?(setupNext.type==='adjustment'?'Guardar y contar':'Guardar y recibir'):undefined} pending={pending?.kind==='create'?pending:null} onClose={()=>{setEditor(null);setSetupNext(null)}} onPending={updatePending} onSaved={saved}/>}
    {movement&&movementItem&&<InventoryMovementForm key={movement.id+movement.type} tenantId={tenantId} item={movementItem} type={movement.type} pending={pending?.kind==='movement'?pending:null} onClose={()=>setMovement(null)} onSaved={saved} onPending={updatePending} onConflict={load}/>}
    {history&&<InventoryHistory tenantId={tenantId} item={history} onClose={()=>setHistory(null)}/>}
    {entry&&<InventoryProductEntry key={tenantId} tenantId={tenantId} items={items} initialItem={entry.item} pending={pending?.kind==='product'?pending:null} onClose={()=>setEntry(null)} onSaved={saved} onPending={updatePending}/>}
    {linking&&<InventorySaleLinks key={tenantId+linking.id} tenantId={tenantId} item={linking} onClose={()=>setLinking(null)} onSaved={message=>{
      setLinking(null);void load().then(()=>setMessage(message))
    }}/>}
    <TextKeyboard isOpen={searchKeyboard} title="Buscar artículo" value={search} onChange={value=>{setSearch(value);setPage(0)}} onConfirm={()=>setSearchKeyboard(false)} onCancel={()=>setSearchKeyboard(false)} maxLength={160}/>
  </div>
}
