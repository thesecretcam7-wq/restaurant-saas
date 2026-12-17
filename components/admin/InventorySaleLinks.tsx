'use client'

import { useEffect, useRef, useState } from 'react'
import { InventoryDialog, InventoryField } from './InventoryDialog'
import { NumericKeyboard } from './NumericKeyboard'
import { TextKeyboard } from './TextKeyboard'
import { inventoryNumber, unitLabel, validQuantity, type InventoryItem } from '@/lib/inventory-workflow'

type Product={id:string;name:string;available:boolean;recipe_count:number}
type Link={menu_item_id:string;inventory_id:string;units_per_sale:number|string;starts_at:string}
const fold=(text:string)=>text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase()

export function InventorySaleLinks({tenantId,item,onClose,onSaved}:{tenantId:string;item:InventoryItem;onClose:()=>void;onSaved:(message:string)=>void}) {
  const [products,setProducts]=useState<Product[]>([]),[links,setLinks]=useState<Link[]>([])
  const [selected,setSelected]=useState(''),[quantity,setQuantity]=useState('1'),[search,setSearch]=useState('')
  const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),[error,setError]=useState('')
  const [keyboard,setKeyboard]=useState<'search'|'quantity'|null>(null)
  const guard=useRef(false),mounted=useRef(true)
  const endpoint='/api/inventory/'+item.id+'/sale-links'
  async function load(signal?:AbortSignal) {
    const response=await fetch(endpoint+'?tenantId='+tenantId,{credentials:'include',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)})
    const data=await response.json()
    if(!response.ok||!Array.isArray(data.products)||!Array.isArray(data.links))throw Error(data.error || 'No se pudieron cargar los productos.')
    if(mounted.current){setProducts(data.products);setLinks(data.links)}
    return data as {products:Product[];links:Link[]}
  }
  useEffect(()=>{
    mounted.current=true;const controller=new AbortController()
    void load(controller.signal).then(data=>{
      if(controller.signal.aborted)return
      const exact=data.products.filter(p=>fold(p.name)===fold(item.product_name)&&!p.recipe_count&&!data.links.some(l=>l.menu_item_id===p.id&&l.inventory_id!==item.id))
      if(exact.length===1){setSelected(exact[0].id);setQuantity(String(data.links.find(l=>l.menu_item_id===exact[0].id)?.units_per_sale || 1))}
    }).catch(error=>{if(!controller.signal.aborted)setError(error.message)}).finally(()=>{if(!controller.signal.aborted)setLoading(false)})
    return()=>{mounted.current=false;controller.abort()}
  },[tenantId,item.id])
  async function save(event:React.FormEvent) {
    event.preventDefault();if(guard.current)return
    const units=inventoryNumber(quantity)
    if(!selected||!validQuantity(units)||units<=0){setError('Elige el producto y la cantidad que se descuenta por venta.');return}
    guard.current=true;setBusy(true);setError('')
    try {
      if(uncertain){
        const fresh=await load()
        if(fresh.links.some(l=>l.inventory_id===item.id&&l.menu_item_id===selected&&Number(l.units_per_sale)===units)){if(mounted.current)onSaved('Vínculo confirmado. Las ventas nuevas actualizarán las existencias.');return}
      }
      const response=await fetch(endpoint,{method:'POST',credentials:'include',cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({tenantId,menuItemId:selected,unitsPerSale:units}),signal:AbortSignal.timeout(12000)})
      const data=await response.json()
      if(!response.ok){setUncertain(response.status>=500||response.status===401||response.status===403);throw Error(data.error || 'No se pudo guardar el vínculo.')}
      if(!data.link?.menu_item_id){setUncertain(true);throw Error('No se recibió la confirmación. Actualiza para comprobar el vínculo.')}
      if(mounted.current)onSaved('Vínculo guardado. Las ventas nuevas actualizarán las existencias.')
    }catch(error){if(mounted.current){setError((error as Error).message);if(error instanceof Error&&['TimeoutError','TypeError','SyntaxError'].includes(error.name))setUncertain(true)}}
    finally{guard.current=false;if(mounted.current)setBusy(false)}
  }
  async function unlink(link:Link) {
    if(guard.current)return;guard.current=true;setBusy(true);setError('')
    try {
      const response=await fetch(endpoint+'?'+new URLSearchParams({tenantId,menuItemId:link.menu_item_id}),{method:'DELETE',credentials:'include',cache:'no-store',signal:AbortSignal.timeout(12000)})
      const data=await response.json()
      if(!response.ok)throw Error(data.error || 'No se pudo desactivar. Actualiza para comprobarlo.')
      if(mounted.current)onSaved('Vínculo desactivado. Los movimientos guardados se conservan.')
    }catch(error){if(mounted.current)setError((error as Error).message)}
    finally{guard.current=false;if(mounted.current)setBusy(false)}
  }
  const own=links.filter(link=>link.inventory_id===item.id),chosen=products.find(product=>product.id===selected)
  return <InventoryDialog title="Descuento al vender" description={item.product_name} busy={busy} onClose={onClose}>
    <form onSubmit={save}><div className="inventory-dialog-body">
      {error&&<p className="inventory-error" role="alert">{error}</p>}
      {loading?<p role="status">Cargando productos…</p>:<>
        <p className="inventory-help">Elige qué producto del TPV utiliza estas existencias. Por ejemplo: vender una botella descuenta una unidad.</p>
        {own.length>0&&<div className="inventory-link-list">{own.map(link=><div key={link.menu_item_id}>
          <span><strong>{products.find(p=>p.id===link.menu_item_id)?.name || 'Producto vinculado'}</strong><small>{Number(link.units_per_sale).toLocaleString('es-ES')} {unitLabel(item.unit)} por venta</small></span>
          <button type="button" className="admin-button-ghost" disabled={busy||uncertain} onClick={()=>void unlink(link)}>Desvincular</button>
        </div>)}</div>}
        <InventoryField label="Buscar producto del TPV" value={search} onChange={setSearch} disabled={busy||uncertain} onKeyboard={()=>setKeyboard('search')}/>
        <label className="inventory-field"><span>Producto del TPV</span><select className="admin-input" aria-label="Producto del TPV" value={selected} disabled={busy||uncertain} onChange={event=>{
          setSelected(event.target.value);setQuantity(String(links.find(l=>l.menu_item_id===event.target.value&&l.inventory_id===item.id)?.units_per_sale || 1))
        }}><option value="">Selecciona un producto</option>{products.filter(p=>p.id===selected||fold(p.name).includes(fold(search))).map(p=>{
          const elsewhere=links.some(l=>l.menu_item_id===p.id&&l.inventory_id!==item.id)
          return <option key={p.id} value={p.id} disabled={Boolean(p.recipe_count)||elsewhere}>{p.name}{p.recipe_count?' · Usa receta':elsewhere?' · Vinculado a otro artículo':!p.available?' · No disponible':''}</option>
        })}</select></label>
        <InventoryField label={'Cantidad descontada por venta ('+unitLabel(item.unit)+')'} value={quantity} numeric onChange={setQuantity} disabled={busy||uncertain} onKeyboard={()=>setKeyboard('quantity')}/>
        <div className="inventory-notice">{chosen&&validQuantity(inventoryNumber(quantity))?<><strong>1 venta de {chosen.name}</strong> descontará {quantity} {unitLabel(item.unit)} de {item.product_name}.</>:'Para bebidas por unidad, indica 1.'}</div>
        <p className="inventory-help">Se aplicará a las ventas nuevas desde que guardes. Empieza con las existencias que tienes contadas ahora. Los cambios conservan el historial.</p>
        {uncertain&&<p className="inventory-notice">La confirmación está pendiente. Comprueba el mismo vínculo antes de cambiar los datos.</p>}
      </>}
    </div><footer className="inventory-dialog-footer"><button type="button" className="admin-button-ghost" disabled={busy} onClick={onClose}>Volver</button>
      {error&&<button type="button" className="admin-button-ghost" disabled={busy} onClick={()=>{setError('');setLoading(true);void load().catch(e=>setError(e.message)).finally(()=>setLoading(false))}}>Actualizar</button>}
      <button type="submit" className="admin-button-primary" disabled={loading||busy||!item.unit}>{busy?'Guardando…':uncertain?'Comprobar vínculo':'Guardar vínculo'}</button>
    </footer></form>
    <TextKeyboard isOpen={keyboard==='search'} title="Buscar producto del TPV" value={search} onChange={setSearch} onConfirm={()=>setKeyboard(null)} onCancel={()=>setKeyboard(null)} maxLength={160}/>
    <NumericKeyboard isOpen={keyboard==='quantity'} title="Cantidad por venta" initialValue={inventoryNumber(quantity,1)} onConfirm={value=>{setQuantity(String(value));setKeyboard(null)}} onCancel={()=>setKeyboard(null)}/>
  </InventoryDialog>
}
