'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { InventoryDialog, InventoryField } from './InventoryDialog'
import { NumericKeyboard } from './NumericKeyboard'
import { TextKeyboard } from './TextKeyboard'
import { inventoryNumber, type InventoryItem } from '@/lib/inventory-workflow'
import { InventorySaveError, saveInventoryCommand, type InventoryCommand } from '@/lib/inventory-client'

type Product={id:string;name:string;recipe_count:number}
const normalized=(value:string)=>value.trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
export function InventoryProductEntry({tenantId,items,initialItem,pending,onClose,onSaved,onPending}:{
  tenantId:string;items:InventoryItem[];initialItem?:InventoryItem;pending?:InventoryCommand|null
  onClose:()=>void;onSaved:(item:InventoryItem)=>void;onPending:(value:InventoryCommand|null)=>void
}) {
  const [products,setProducts]=useState<Product[]>([]),[loaded,setLoaded]=useState(false),[loadError,setLoadError]=useState(''),[attempt,setAttempt]=useState(0)
  const [productId,setProductId]=useState(String(pending?.body.menuItemId || '')),[search,setSearch]=useState('')
  const [quantity,setQuantity]=useState(String(pending?.body.quantity ?? '')),[keyboard,setKeyboard]=useState<'search'|'quantity'|null>(null)
  const [busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(Boolean(pending)),[error,setError]=useState('')
  const frozen=useRef<InventoryCommand|null>(pending || null),guard=useRef(false),mounted=useRef(true)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  useEffect(()=>{
    const controller=new AbortController();setLoadError('')
    void fetch('/api/inventory/product-stock?tenantId='+tenantId,{credentials:'include',cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])})
      .then(async response=>{const data=await response.json();if(!response.ok||!Array.isArray(data.products))throw Error(data.error || 'No se pudieron cargar los productos.');return data.products as Product[]})
      .then(rows=>{
        if(controller.signal.aborted)return
        setProducts(rows);setLoaded(true)
        if(initialItem&&!pending){
          const linked=rows.filter(product=>initialItem.sale_links?.some(link=>link.menu_item_id===product.id))
          const matching=linked.length?linked:rows.filter(product=>normalized(product.name)===normalized(initialItem.product_name))
          if(matching.length===1)setProductId(matching[0].id)
        }
      }).catch(error=>{if(!controller.signal.aborted)setLoadError(error.message)})
    return()=>controller.abort()
  },[tenantId,initialItem,pending,attempt])
  const visible=useMemo(()=>products.filter(product=>product.id===productId||normalized(product.name).includes(normalized(search))),[products,productId,search])
  const product=products.find(product=>product.id===productId)
  const linked=items.filter(item=>item.sale_links?.some(link=>link.menu_item_id===productId))
  const matches=linked.length?linked:items.filter(item=>product&&normalized(item.product_name)===normalized(product.name))
  const stock=matches.length===1?matches[0]:null
  const units=inventoryNumber(quantity),fmt=(value:number)=>value.toLocaleString('es-ES',{maximumFractionDigits:3})
  async function submit(event:React.FormEvent){
    event.preventDefault();if(guard.current)return;setError('')
    if(!uncertain&&(!product||product.recipe_count||!Number.isInteger(units)||units<=0||units>999999999)){
      setError('Elige un producto y escribe un número entero de unidades mayor que cero.');return
    }
    guard.current=true;setBusy(true)
    const command=frozen.current || {kind:'product' as const,tenantId,body:{tenantId,menuItemId:productId,quantity:units,requestId:crypto.randomUUID()}}
    frozen.current=command
    try{
      const data=await saveInventoryCommand(command)
      if(!mounted.current)return
      onPending(null);onSaved(data.updated)
    }catch(error){
      if(!mounted.current)return
      setError((error as Error).message)
      if(error instanceof InventorySaveError&&error.uncertain){setUncertain(true);onPending(command)}
      else {setUncertain(false);frozen.current=null;onPending(null)}
    }finally{guard.current=false;if(mounted.current)setBusy(false)}
  }
  return <InventoryDialog title="Añadir unidades" description="Elige un producto que ya tienes creado e indica cuántas unidades entran." onClose={onClose} busy={busy}>
    <form onSubmit={submit}><div className="inventory-dialog-body">
      {error&&<p role="alert" className="inventory-error">{error}</p>}
      {loadError&&<div role="alert" className="inventory-error">{loadError} <button type="button" className="admin-button-ghost" onClick={()=>setAttempt(value=>value+1)}>Cargar productos</button></div>}
      {!loaded&&!loadError&&<p role="status">Cargando productos…</p>}
      {uncertain&&<p className="inventory-notice">La entrada está pendiente de confirmar. Comprobaremos la misma solicitud para no sumar dos veces.</p>}
      {loaded&&<>
        <InventoryField label="Buscar producto" value={search} onChange={setSearch} disabled={busy||uncertain} onKeyboard={()=>setKeyboard('search')} placeholder="Nombre del producto"/>
        <label className="inventory-field">Producto<select aria-label="Producto" className="admin-input" value={productId} disabled={busy||uncertain} onChange={event=>setProductId(event.target.value)} required>
          <option value="">Elige un producto</option>
          {visible.map(product=><option key={product.id} value={product.id} disabled={Boolean(product.recipe_count)}>{product.name}{product.recipe_count?' · Usa ingredientes':''}</option>)}
        </select></label>
      </>}
      <InventoryField label="Unidades que añades" value={quantity} numeric onChange={setQuantity} disabled={busy||uncertain} onKeyboard={()=>setKeyboard('quantity')} required/>
      {product&&!product.recipe_count&&(!stock||stock.unit==='unidad'||!stock.unit)&&<div className="inventory-preview">
        <div><span>Existencias actuales</span><strong>{stock?fmt(stock.current_stock):'0'} ud.</strong></div>
        <div><span>Añades</span><strong>+{Number.isInteger(units)&&units>0?fmt(units):'0'}</strong></div>
        <div><span>Quedarán</span><strong>{fmt((stock?.current_stock || 0)+(Number.isInteger(units)&&units>0?units:0))} ud.</strong></div>
      </div>}
      <p className="inventory-help">Cada unidad cobrada descontará una unidad del inventario. Si tienes 12 y añades 24, quedarán 36. No se crea otro producto ni se registra un gasto.</p>
    </div><footer className="inventory-dialog-footer"><button type="button" className="admin-button-ghost" disabled={busy} onClick={onClose}>{uncertain?'Volver al inventario':'Cancelar'}</button>
      <button type="submit" className="admin-button-primary" disabled={busy||(!uncertain&&!loaded)}>{busy?'Guardando…':uncertain?'Comprobar operación':'Añadir unidades'}</button>
    </footer></form>
    <NumericKeyboard isOpen={keyboard==='quantity'} title="Unidades que añades" initialValue={inventoryNumber(quantity,0)} onConfirm={value=>{setQuantity(String(value));setKeyboard(null)}} onCancel={()=>setKeyboard(null)}/>
    <TextKeyboard isOpen={keyboard==='search'} title="Buscar producto" value={search} onChange={setSearch} onConfirm={()=>setKeyboard(null)} onCancel={()=>setKeyboard(null)} maxLength={160}/>
  </InventoryDialog>
}
