/**
 * IndexedDB Storage for Offline-First functionality
 * Handles local data persistence and sync management
 */

import type { CashClosingStats } from '../cash-closing'

const DB_NAME = 'eccofood-offline'
const DB_VERSION = 2
const STORES = {
  ORDERS: 'orders',
  MENU_ITEMS: 'menu_items',
  CATEGORIES: 'categories',
  TABLES: 'tables',
  TENANT_CONFIG: 'tenant_config',
  PENDING_OPERATIONS: 'pending_operations',
}

export interface OfflineOrder {
  id: string
  orderId: string
  orderNumber: string
  tenantId?: string
  customerInfo?: {
    name: string
    email?: string | null
    phone: string
  }
  items: Array<{
    menu_item_id?: string | null
    name: string
    quantity: number
    qty?: number
    price: number
    notes?: string | null
    is_manual?: boolean
  }>
  subtotal: number
  discount: number
  total: number
  paymentMethod: 'cash' | 'stripe' | 'card'
  deliveryType?: 'delivery' | 'pickup' | 'takeaway' | 'dine-in'
  deliveryFee?: number | null
  deliveryZoneId?: string | null
  deliveryZoneName?: string | null
  deliveryAddress?: string | null
  waiter_id?: string | null
  waiterName?: string | null
  table_id?: string | null
  tableNumber?: number | null
  tip?: number | null
  notes?: string | null
  amountPaid?: number | null
  source?: 'pos-offline'
  status: 'pending' | 'completed'
  createdAt: string
  syncedAt?: string
}

export interface PendingOperation {
  id: string
  type: 'create' | 'update' | 'delete'
  table: string
  data: any
  tenantId?: string
  localOrderId?: string
  timestamp: number
  synced: boolean
}

export interface POSBootstrapCache {
  tenantId: string
  categories: any[]
  menu: any[]
  tables: any[]
  tenant: any | null
  settings: any | null
  branding: any | null
  cachedAt: string
}

export interface POSCashClosingCache {
  tenantId: string
  mode: 'current' | 'pending'
  stats: CashClosingStats
  cachedAt: string
}

export class OfflineStorage {
  private db: IDBDatabase | null = null
  private dbPromise: Promise<IDBDatabase>

  constructor() {
    this.dbPromise = this.initDB()
  }

  /**
   * Initialize IndexedDB database
   */
  private initDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)

      request.onerror = () => {
        console.error('Failed to open IndexedDB:', request.error)
        reject(request.error)
      }

      request.onsuccess = () => {
        this.db = request.result
        resolve(this.db)
      }

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result

        // Create object stores
        if (!db.objectStoreNames.contains(STORES.ORDERS)) {
          db.createObjectStore(STORES.ORDERS, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORES.MENU_ITEMS)) {
          db.createObjectStore(STORES.MENU_ITEMS, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORES.CATEGORIES)) {
          db.createObjectStore(STORES.CATEGORIES, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORES.TABLES)) {
          db.createObjectStore(STORES.TABLES, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORES.TENANT_CONFIG)) {
          db.createObjectStore(STORES.TENANT_CONFIG, { keyPath: 'key' })
        }
        if (!db.objectStoreNames.contains(STORES.PENDING_OPERATIONS)) {
          db.createObjectStore(STORES.PENDING_OPERATIONS, { keyPath: 'id' })
        }
      }
    })
  }

  /**
   * Ensure DB is ready
   */
  private async getDB(): Promise<IDBDatabase> {
    if (this.db) return this.db
    return this.dbPromise
  }

  async readPOSTableJournal<T>(tenantId: string): Promise<T | null> {
    const db = await this.getDB()
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORES.TENANT_CONFIG, 'readonly').objectStore(STORES.TENANT_CONFIG).get('pos-table-journal:' + tenantId)
      request.onsuccess = () => resolve(request.result?.tenantId === tenantId ? request.result.value : null)
      request.onerror = () => reject(request.error)
    })
  }

  // One transaction serializes edits/acknowledgements across tabs. Resolve only
  // after commit, so the cart is never cleared on an uncommitted local write.
  async updatePOSTableJournal<T>(tenantId: string, change: (previous: T | null) => T): Promise<T> {
    const db = await this.getDB(), key = 'pos-table-journal:' + tenantId
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORES.TENANT_CONFIG, 'readwrite'), store = transaction.objectStore(STORES.TENANT_CONFIG)
      let next: T
      let changeError: unknown
      transaction.oncomplete = () => resolve(next)
      transaction.onabort = transaction.onerror = () => reject(changeError || transaction.error || new Error('No se pudo guardar la mesa en este dispositivo.'))
      const request = store.get(key)
      request.onsuccess = () => {
        try {
          const previous = request.result?.tenantId === tenantId ? request.result.value : null
          const before = JSON.stringify(previous)
          next = change(previous)
          if (before !== JSON.stringify(next)) store.put({ key, tenantId, value: next })
        } catch (error) { changeError = error; transaction.abort() }
      }
    })
  }

  /**
   * Save order to local storage
   */
  async saveOrder(order: OfflineOrder): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.ORDERS], 'readwrite')
      const store = transaction.objectStore(STORES.ORDERS)

      return new Promise((resolve, reject) => {
        const request = store.put({
          ...order,
          createdAt: order.createdAt || new Date().toISOString(),
        })
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error saving order:', error)
      throw error
    }
  }

  /**
   * Get all orders
   */
  async getOrders(): Promise<OfflineOrder[]> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.ORDERS], 'readonly')
      const store = transaction.objectStore(STORES.ORDERS)

      return new Promise((resolve, reject) => {
        const request = store.getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting orders:', error)
      throw error
    }
  }

  /**
   * Get unsync
ed orders
   */
  async getUnsyncedOrders(): Promise<OfflineOrder[]> {
    const orders = await this.getOrders()
    return orders.filter(o => !o.syncedAt)
  }

  async savePOSOrder(order: OfflineOrder, operation: PendingOperation): Promise<void> {
    const db = await this.getDB()
    const transaction = db.transaction([STORES.ORDERS, STORES.PENDING_OPERATIONS], 'readwrite')
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('No se pudo guardar la venta localmente.'))
      transaction.objectStore(STORES.ORDERS).put(order)
      transaction.objectStore(STORES.PENDING_OPERATIONS).put(operation)
    })
  }

  async confirmPOSOrderSynced(orderId: string): Promise<void> {
    const db = await this.getDB()
    const transaction = db.transaction([STORES.ORDERS, STORES.PENDING_OPERATIONS], 'readwrite')
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('No se pudo confirmar la sincronizacion local.'))
      const store = transaction.objectStore(STORES.ORDERS)
      const request = store.get(orderId)
      request.onsuccess = () => {
        if (!request.result) { transaction.abort(); return }
        store.put({ ...request.result, syncedAt: new Date().toISOString() })
        transaction.objectStore(STORES.PENDING_OPERATIONS).delete(`pos-order-${orderId}`)
      }
    })
  }

  /**
   * Mark order as synced
   */
  async markOrderSynced(orderId: string): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.ORDERS], 'readwrite')
      const store = transaction.objectStore(STORES.ORDERS)

      const getRequest = store.get(orderId)

      return new Promise((resolve, reject) => {
        getRequest.onsuccess = () => {
          const order = getRequest.result
          if (order) {
            order.syncedAt = new Date().toISOString()
            const putRequest = store.put(order)
            putRequest.onsuccess = () => resolve()
            putRequest.onerror = () => reject(putRequest.error)
          } else {
            resolve()
          }
        }
        getRequest.onerror = () => reject(getRequest.error)
      })
    } catch (error) {
      console.error('Error marking order synced:', error)
      throw error
    }
  }

  /**
   * Save menu items to cache
   */
  async cacheMenuItems(items: any[]): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.MENU_ITEMS], 'readwrite')
      const store = transaction.objectStore(STORES.MENU_ITEMS)

      return new Promise((resolve, reject) => {
        // Clear existing
        store.clear()

        // Add new items
        items.forEach(item => {
          store.add(item)
        })

        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } catch (error) {
      console.error('Error caching menu items:', error)
      throw error
    }
  }

  async cachePOSBootstrap(tenantId: string, data: Omit<POSBootstrapCache, 'tenantId' | 'cachedAt'>): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction(
        [STORES.MENU_ITEMS, STORES.CATEGORIES, STORES.TABLES, STORES.TENANT_CONFIG],
        'readwrite'
      )

      const menuStore = transaction.objectStore(STORES.MENU_ITEMS)
      const categoryStore = transaction.objectStore(STORES.CATEGORIES)
      const tableStore = transaction.objectStore(STORES.TABLES)
      const configStore = transaction.objectStore(STORES.TENANT_CONFIG)

      menuStore.clear()
      categoryStore.clear()
      tableStore.clear()

      ;(data.menu || []).forEach((item: any) => menuStore.put({ ...item, tenantId }))
      ;(data.categories || []).forEach((category: any) => categoryStore.put({ ...category, tenantId }))
      ;(data.tables || []).forEach((table: any) => tableStore.put({ ...table, tenantId }))

      const payload: POSBootstrapCache = {
        tenantId,
        categories: data.categories || [],
        menu: data.menu || [],
        tables: data.tables || [],
        tenant: data.tenant || null,
        settings: data.settings || null,
        branding: data.branding || null,
        cachedAt: new Date().toISOString(),
      }

      configStore.put({
        key: `pos-bootstrap-${tenantId}`,
        ...payload,
      })

      return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } catch (error) {
      console.error('Error caching POS bootstrap:', error)
      throw error
    }
  }

  async getPOSBootstrap(tenantId: string): Promise<POSBootstrapCache | null> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.TENANT_CONFIG], 'readonly')
      const store = transaction.objectStore(STORES.TENANT_CONFIG)

      return new Promise((resolve, reject) => {
        const request = store.get(`pos-bootstrap-${tenantId}`)
        request.onsuccess = () => {
          const result = request.result
          resolve(result ? {
            tenantId: result.tenantId,
            categories: result.categories || [],
            menu: result.menu || [],
            tables: result.tables || [],
            tenant: result.tenant || null,
            settings: result.settings || null,
            branding: result.branding || null,
            cachedAt: result.cachedAt,
          } : null)
        }
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting POS bootstrap:', error)
      return null
    }
  }

  async cachePOSCashClosing(tenantId: string, mode: 'current' | 'pending', stats: CashClosingStats | null, requestedAt = Date.now()): Promise<void> {
    const db = await this.getDB()
    const transaction = db.transaction([STORES.TENANT_CONFIG], 'readwrite')
    const store = transaction.objectStore(STORES.TENANT_CONFIG)
    const key = `pos-closing-${tenantId}-${mode}`
    const marker = store.get(`pos-closing-${tenantId}-reset`)
    marker.onsuccess = () => {
      // A read started before a confirmed closing cannot restore its old totals.
      if (Number(marker.result?.at || 0) > requestedAt) return
      if (stats) store.put({ key, tenantId, mode, stats, cachedAt: new Date().toISOString() })
      else store.delete(key)
    }
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('No se pudo guardar la consulta local del corte.'))
    })
  }

  async getPOSCashClosing(tenantId: string, mode: 'current' | 'pending'): Promise<POSCashClosingCache | null> {
    const db = await this.getDB()
    const transaction = db.transaction([STORES.TENANT_CONFIG], 'readonly')
    const request = transaction.objectStore(STORES.TENANT_CONFIG).get(`pos-closing-${tenantId}-${mode}`)
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(request.result?.tenantId === tenantId && request.result?.mode === mode ? request.result : null)
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('No se pudo leer la consulta local del corte.'))
    })
  }

  async clearPOSCashClosing(tenantId: string): Promise<void> {
    const db = await this.getDB()
    const transaction = db.transaction([STORES.TENANT_CONFIG], 'readwrite')
    const store = transaction.objectStore(STORES.TENANT_CONFIG)
    store.put({ key: `pos-closing-${tenantId}-reset`, at: Date.now() })
    store.delete(`pos-closing-${tenantId}-current`)
    store.delete(`pos-closing-${tenantId}-pending`)
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('No se pudo renovar la consulta local del corte.'))
    })
  }

  async getLatestPOSBootstrap(): Promise<POSBootstrapCache | null> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.TENANT_CONFIG], 'readonly')
      const store = transaction.objectStore(STORES.TENANT_CONFIG)

      return new Promise((resolve, reject) => {
        const request = store.getAll()
        request.onsuccess = () => {
          const bootstraps = (request.result || [])
            .filter((result: any) => String(result?.key || '').startsWith('pos-bootstrap-') && result.tenantId)
            .sort((a: any, b: any) => String(b.cachedAt || '').localeCompare(String(a.cachedAt || '')))
          const result = bootstraps[0]
          resolve(result ? {
            tenantId: result.tenantId,
            categories: result.categories || [],
            menu: result.menu || [],
            tables: result.tables || [],
            tenant: result.tenant || null,
            settings: result.settings || null,
            branding: result.branding || null,
            cachedAt: result.cachedAt,
          } : null)
        }
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting latest POS bootstrap:', error)
      return null
    }
  }

  /**
   * Get cached menu items
   */
  async getMenuItems(): Promise<any[]> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.MENU_ITEMS], 'readonly')
      const store = transaction.objectStore(STORES.MENU_ITEMS)

      return new Promise((resolve, reject) => {
        const request = store.getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting menu items:', error)
      return []
    }
  }

  /**
   * Cache categories
   */
  async cacheCategories(categories: any[]): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.CATEGORIES], 'readwrite')
      const store = transaction.objectStore(STORES.CATEGORIES)

      return new Promise((resolve, reject) => {
        store.clear()
        categories.forEach(cat => {
          store.add(cat)
        })
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } catch (error) {
      console.error('Error caching categories:', error)
      throw error
    }
  }

  /**
   * Get cached categories
   */
  async getCategories(): Promise<any[]> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.CATEGORIES], 'readonly')
      const store = transaction.objectStore(STORES.CATEGORIES)

      return new Promise((resolve, reject) => {
        const request = store.getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting categories:', error)
      return []
    }
  }

  /**
   * Add pending operation
   */
  async addPendingOperation(operation: PendingOperation): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.PENDING_OPERATIONS], 'readwrite')
      const store = transaction.objectStore(STORES.PENDING_OPERATIONS)

      return new Promise((resolve, reject) => {
        const request = store.put(operation)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error adding pending operation:', error)
      throw error
    }
  }

  /**
   * Get all pending operations
   */
  async getPendingOperations(): Promise<PendingOperation[]> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.PENDING_OPERATIONS], 'readonly')
      const store = transaction.objectStore(STORES.PENDING_OPERATIONS)

      return new Promise((resolve, reject) => {
        const request = store.getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error getting pending operations:', error)
      return []
    }
  }

  /**
   * Remove pending operation
   */
  async removePendingOperation(id: string): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction([STORES.PENDING_OPERATIONS], 'readwrite')
      const store = transaction.objectStore(STORES.PENDING_OPERATIONS)

      return new Promise((resolve, reject) => {
        const request = store.delete(id)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    } catch (error) {
      console.error('Error removing pending operation:', error)
      throw error
    }
  }

  /**
   * Clear all data
   */
  async clearAll(): Promise<void> {
    try {
      const db = await this.getDB()
      const transaction = db.transaction(
        [
          STORES.ORDERS,
          STORES.MENU_ITEMS,
          STORES.CATEGORIES,
          STORES.TABLES,
          STORES.TENANT_CONFIG,
          STORES.PENDING_OPERATIONS,
        ],
        'readwrite'
      )

      Object.values(STORES).forEach(storeName => {
        if (transaction.objectStoreNames.contains(storeName)) {
          transaction.objectStore(storeName).clear()
        }
      })

      return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } catch (error) {
      console.error('Error clearing data:', error)
      throw error
    }
  }
}

// Singleton instance
let storageInstance: OfflineStorage | null = null

export function getOfflineStorage(): OfflineStorage {
  if (!storageInstance) {
    storageInstance = new OfflineStorage()
  }
  return storageInstance
}
