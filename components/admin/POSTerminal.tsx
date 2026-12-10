'use client';

import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import NavigationPending from '@/components/NavigationPending';
import { getOverlayTarget } from '@/lib/overlay-target';
import { createClient } from '@/lib/supabase/client';
import { ShoppingCart, Plus, Minus, Trash2, Search, DollarSign, CreditCard, Maximize2, Minimize2, Calculator, Lock, Unlock, GripVertical, Clock, Truck, Store, UtensilsCrossed, Archive, Monitor, Printer, CalendarDays, Download, PencilLine, X, Check, ReceiptText } from 'lucide-react';
import { TableMap } from './TableMap';
import { POSPayment } from './POSPayment';
import { POSProductGrid } from './POSProductGrid';
import { POSNewProductModal, type CreatedPOSProduct } from './POSNewProductModal';
import { NumericKeyboard } from './NumericKeyboard';
import { TextKeyboard } from './TextKeyboard';
import { CashClosingModal } from './CashClosingModal';
import { BillPaymentModal } from './BillPaymentModal';
import { Toast } from './Toast';
import { POSOrderLookup } from './POSOrderLookup';
import { saveCartToSupabase, loadCartFromSupabase, abandonCart, abandonCurrentCartSession, loadOrderToCart, getCartSessionId } from '@/lib/pos-cart-sync';
import { createPOSCartClient } from '@/lib/pos-cart-api-client';
import type { CashClosingStats } from '@/lib/cash-closing';
import type { ReceiptData } from '@/types/printer';
import { getCurrencyByCountry, formatPriceWithCurrency } from '@/lib/currency';
import { calculateTaxAmount, isTaxIncludedCountry } from '@/lib/order-totals';
import { preloadPrinterForPrint, printCashClosingReceipt, printKitchenTicket, printReceipt, savePrinterLog, openCashDrawer } from '@/lib/pos-printer';
import { countPendingPOSOrders, isNetworkPaymentError, saveOfflinePOSOrder, syncOfflinePOSOrders } from '@/lib/offline/pos-sync';
import { getOfflineStorage } from '@/lib/offline/storage';
import { buildOfflineCashClosing, type OfflineCashClosingPreview } from '@/lib/offline/cash-closing';
import { useWakeLock } from '@/lib/hooks/useWakeLock';
import { reconcileSavedDineInOrder, uniqueDineInOrders } from '@/lib/pos-dine-in-orders';
import { getPOSCartLineKey, getPOSItemQuantities, getPOSTableItemKey as getOrderItemKey, mergePOSTableOrdersToCart as mergeOrdersToCart, takePOSItemQuantities } from '@/lib/pos-table-items';
import { canReachPOSCloud, fetchPOSBootstrapWithTimeout } from '@/lib/pos-cloud-connectivity';
import { getClosingRequestId, confirmClosingRequest } from '@/lib/pos-closing-request';
import { createDeferredVisibleRefresh } from '@/lib/deferred-visible-refresh';
import { createPOSBackgroundRetry } from '@/lib/pos-background-retry';
import { fetchPOSPayment, fetchPOSSecurityToken, POSPaymentConfirmationError } from '@/lib/pos-payment-request';
import { getPreviousPOSSaleDate } from '@/lib/pos-business-date';
import { getRestaurantTimeZone } from '@/lib/restaurant-time';
import { partitionPOSTableOrders } from '@/lib/pos-table-period';
import { decodePOSCartState, encodePOSCartState } from '@/lib/pos-cart-state';
import type { CartData } from '@/lib/pos-cart-sync';

interface MenuItem {
  id: string;
  name: string;
  price: number;
  category_id: string;
  image_url?: string;
  available?: boolean;
  sort_order?: number | null;
}

interface CartItem {
  menu_item_id: string;
  name: string;
  price: number;
  quantity: number;
  notes?: string;
  is_manual?: boolean;
}

interface Category {
  id: string;
  name: string;
}

type POSMode = 'simple' | 'table';
type PaymentMethod = 'cash' | 'stripe' | 'mixed';
type CashClosingMode = 'current' | 'pending';
type BillPaymentMethod = 'cash' | 'external';
type TouchTextRequest = {
  title: string;
  value: string;
  maxLength?: number;
  multiline?: boolean;
};
const MANUAL_CHARGE_NAME = 'Cobro manual';
const DEFAULT_POS_WAITER_NAME = 'TPV';
const POS_CONNECTIVITY_POLLING_MS = 60000;
const POS_CART_REMOTE_SYNC_DEBOUNCE_MS = 2500;
const POS_MENU_REFRESH_FALLBACK_MS = 300000;
const POS_BOOTSTRAP_FAILURE_BACKOFF_MS = 60000;
const POS_ORDERS_REFRESH_FALLBACK_MS = 45000;
const CASH_CLOSING_REFRESH_FALLBACK_MS = 5 * 60_000;
const POS_DINE_IN_MUTE_MS = 2 * 60 * 1000;
const POS_DINE_IN_LOCAL_CLOSE_SUPPRESS_MS = 2 * 60 * 1000;
const CSRF_REFRESH_SKEW_MS = 5 * 60 * 1000;

declare global {
  interface Window {
    EccofoodAndroidTapToPay?: {
      payTable: (payload: string) => void;
    };
  }
}

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

function getLoggedStaffFromBrowser(tenantId: string) {
  if (typeof window === 'undefined') return { staffId: null as string | null, staffName: '' };
  const storedTenant = sessionStorage.getItem('staff_tenant');
  if (storedTenant !== tenantId) return { staffId: null, staffName: '' };
  return {
    staffId: sessionStorage.getItem('staff_id'),
    staffName: sessionStorage.getItem('staff_name') || '',
  };
}

interface IncomingOrder {
  id: string;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  delivery_type: 'delivery' | 'pickup';
  delivery_address?: string;
  total: number;
  status: string;
  payment_status?: string | null;
  items: { name: string; qty?: number; quantity?: number; price: number }[];
  created_at: string;
}

interface DineInOrder {
  id: string;
  order_number: string;
  table_number: number | null;
  waiter_name: string | null;
  notes?: string | null;
  source?: string | null;
  total: number;
  payment_status: string;
  status: string;
  created_at: string;
  items: { name: string; qty?: number; quantity?: number; price: number; item_id?: string | null; menu_item_id?: string | null; notes?: string | null; is_manual?: boolean }[];
}

function isPosCreatedDineInOrder(order: { source?: string | null; notes?: string | null; waiter_name?: string | null }) {
  return (
    order.source === 'pos' ||
    order.waiter_name === DEFAULT_POS_WAITER_NAME ||
    String(order.notes || '').toLowerCase().includes('comanda enviada desde tpv')
  );
}

function isCSRFTokenFresh(token: string) {
  const [, timestampStr] = token.split('.');
  const timestamp = Number(timestampStr);
  if (!Number.isFinite(timestamp)) return false;

  const maxAge = 24 * 60 * 60 * 1000;
  return Date.now() - timestamp < maxAge - CSRF_REFRESH_SKEW_MS;
}

type SplitSelection = Record<string, number>;

interface TableGroup {
  tableNumber: number;
  orders: DineInOrder[];
  totalAmount: number;
  itemCount: number;
  waiters: string[];
  oldestOrder: DineInOrder;
  allItems: { name: string; qty?: number; quantity?: number; price: number; item_id?: string | null; menu_item_id?: string | null; notes?: string | null; is_manual?: boolean }[];
}

interface RestaurantTable {
  id: string;
  table_number: number;
  seats: number;
  location?: string;
}

interface DeliveryZone {
  id: string;
  name: string;
  fee: number;
  min_order?: number;
}

interface LoadedOrderContext {
  id: string;
  orderNumber?: string | null;
  paymentStatus?: string | null;
  status?: string | null;
  deliveryFee: number;
  deliveryZoneId?: string | null;
  deliveryZoneName?: string | null;
  originalTotal: number;
  paymentMethod?: PaymentMethod;
  deliveryType?: string | null;
  tableNumber?: number | null;
}

type LastSaleReceipt = ReceiptData & {
  savedAt: string;
};

interface HeldPOSAccount {
  id: string;
  label: string;
  createdAt: string;
  items: CartItem[];
  total: number;
  discount: number;
  discountCode: string;
  tip: number;
  paymentMethod: PaymentMethod;
  posMode: POSMode;
  posOrderType: 'takeaway' | 'pickup' | 'delivery';
  selectedTableId: string | null;
  selectedTableNumber: number | null;
  selectedStaffId: string | null;
  selectedStaffName: string;
  selectedDeliveryZoneId: string | null;
}

interface ReservationSummary {
  id: string;
  customer_name: string;
  party_size: number;
  reservation_time: string;
  status: string;
}

function getOrderItemQty(item: { qty?: number; quantity?: number }) {
  return Number(item.qty ?? item.quantity ?? 1);
}

function getOrderItemsTotal(items: Array<{ price: number; qty?: number; quantity?: number }> = []) {
  return items.reduce((sum, item) => sum + Number(item.price || 0) * getOrderItemQty(item), 0);
}

function getHeldAccountItemCount(account: HeldPOSAccount) {
  return account.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
}

function formatHeldAccountTime(createdAt: string, locale: string) {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function normalizePOSPaymentMethod(value: unknown): PaymentMethod {
  return value === 'stripe' || value === 'mixed' ? value : 'cash';
}

function buildPaymentBreakdown(method: PaymentMethod, total: number, cashAmount?: number) {
  const roundedTotal = Math.round((Number(total) || 0) * 100) / 100;
  if (method !== 'mixed') return null;

  const cash = Math.round((Number(cashAmount) || 0) * 100) / 100;
  const card = Math.round((roundedTotal - cash) * 100) / 100;
  if (cash <= 0 || card <= 0) return null;

  return [
    { method: 'cash', amount: cash },
    { method: 'stripe', amount: card },
  ];
}

async function fetchPendingCashClosingStats(tenantId: string, signal?: AbortSignal): Promise<CashClosingStats | null> {
  const requestedAt = Date.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 25_000);
  try {
    const response = await fetch(`/api/pos/cash-closing?tenantId=${encodeURIComponent(tenantId)}&mode=pending`, {
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || 'No se pudo consultar el cierre pendiente');
    }

    const payload = await response.json();
    const stats = payload.stats || null;
    await getOfflineStorage().cachePOSCashClosing(tenantId, 'pending', stats, requestedAt).catch(() => console.warn('No se pudo guardar la consulta local del corte pendiente'));
    return stats;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

// ─── Timer Hook ───────────────────────────────────────────────────────────────
async function fetchCurrentCashClosingStats(tenantId: string): Promise<CashClosingStats> {
  const requestedAt = Date.now();
  const response = await fetch(`/api/pos/cash-closing?tenantId=${encodeURIComponent(tenantId)}&mode=current`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || 'No se pudo consultar el cierre actual');
  }

  const payload = await response.json();
  if (!payload.stats) throw new Error('El servidor no confirmó los datos del corte');
  await getOfflineStorage().cachePOSCashClosing(tenantId, 'current', payload.stats, requestedAt).catch(() => console.warn('No se pudo guardar la consulta local del corte'));
  return payload.stats;
}

async function saveCashClosingViaApi(args: {
  requestId: string;
  tenantId: string;
  mode: CashClosingMode;
  staffId: string | null;
  staffName: string;
  actualCashCount: number;
  notes: string;
}): Promise<{ closing: any; stats: CashClosingStats; replayed?: boolean }> {
  const response = await fetch('/api/pos/cash-closing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(30_000),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || 'No se pudo guardar el cierre de caja');
  }

  if (!payload.closing?.id || !payload.stats) throw new Error('No se pudo confirmar el cierre. Reintenta para recuperar su confirmación.');
  return { closing: payload.closing, stats: payload.stats, replayed: payload.replayed === true };
}

async function saveBillPaymentViaApi(args: {
  tenantId: string;
  staffId: string | null;
  staffName: string;
  paymentMethod: BillPaymentMethod;
  supplierName: string;
  concept: string;
  invoiceNumber: string;
  amount: number;
  notes: string;
}) {
  const response = await fetch('/api/pos/bill-payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(args),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || 'No se pudo registrar el pago de factura');
  }

  return payload.payment;
}

function useElapsedMinutes(createdAt: string): number {
  const [minutes, setMinutes] = useState(() =>
    Math.floor((Date.now() - new Date(createdAt).getTime()) / 60000)
  );

  useEffect(() => {
    const calc = () =>
      setMinutes(Math.floor((Date.now() - new Date(createdAt).getTime()) / 60000));
    const interval = setInterval(calc, 30000);
    return () => clearInterval(interval);
  }, [createdAt]);

  return minutes;
}

// ─── Urgency Helpers ─────────────────────────────────────────────────────────
function getUrgencyBorder(minutes: number) {
  if (minutes < 5) return 'border-green-500';
  if (minutes < 10) return 'border-yellow-500';
  return 'border-red-500';
}

function getTimerColor(minutes: number) {
  if (minutes < 5) return 'text-green-400';
  if (minutes < 10) return 'text-yellow-400';
  return 'text-red-400';
}

// ─── Table Group Card ─────────────────────────────────────────────────────────
function TableGroupCard({
  group,
  onBillTable,
  onPrintKitchen,
  onVoidItem,
  expanded,
  onToggleExpand,
  currencyInfo,
}: {
  group: TableGroup;
  onBillTable: (orders: DineInOrder[]) => void;
  onPrintKitchen: (orders: DineInOrder[]) => void;
  onVoidItem: (orderId: string, itemIndex: number) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  currencyInfo: { code: string; locale: string };
}) {
  const minutes = useElapsedMinutes(group.oldestOrder.created_at);

  return (
    <div className={`pos-card border-2 ${getUrgencyBorder(minutes)} rounded-xl overflow-hidden transition-all duration-200`}>
      <div className="p-3 flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="bg-cyan-300/12 border border-cyan-300/35 rounded-xl w-11 h-11 flex items-center justify-center shrink-0">
            <span className="text-cyan-200 font-black text-base">{group.tableNumber}</span>
          </div>
          <div>
            <p className="text-white font-bold text-sm">Mesa {group.tableNumber}</p>
            <p className="text-gray-400 text-xs">
              {group.orders.length} comanda{group.orders.length > 1 ? 's' : ''} · {group.itemCount} items
            </p>
            {group.waiters.length > 0 && (
              <p className="text-gray-500 text-xs truncate max-w-[110px]">{group.waiters.join(', ')}</p>
            )}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <span className={`text-xs font-bold ${getTimerColor(minutes)} flex items-center gap-0.5`}>
            <Clock className="w-3 h-3" />
            {minutes}m
          </span>
          <span className="text-emerald-400 font-black text-sm">
            {formatPriceWithCurrency(group.totalAmount, currencyInfo.code, currencyInfo.locale)}
          </span>
        </div>
      </div>

      <button
        onClick={onToggleExpand}
        className="w-full px-3 pb-2 flex items-center gap-1 text-gray-500 hover:text-gray-300 text-xs transition-colors"
      >
        <span>{expanded ? '▲' : '▼'}</span>
        <span>{expanded ? 'Ocultar' : 'Ver'} items</span>
      </button>

      {expanded && (
        <div className="mx-3 mb-2 bg-black/24 rounded-lg p-1.5 max-h-36 overflow-y-auto space-y-0.5">
          {group.orders.map(order =>
            (order.items || []).map((item, itemIdx) => (
              <div key={`${order.id}-${itemIdx}`} className="flex items-center justify-between text-xs gap-1 group/row hover:bg-gray-800/60 rounded px-1 py-0.5">
                <span className="text-gray-300 flex-1 truncate">{getOrderItemQty(item)}× {item.name}</span>
                <span className="text-gray-500 shrink-0">
                  {formatPriceWithCurrency(item.price * getOrderItemQty(item), currencyInfo.code, currencyInfo.locale)}
                </span>
                <button
                  onClick={() => onVoidItem(order.id, itemIdx)}
                  className="opacity-0 group-hover/row:opacity-100 text-red-400 hover:text-red-300 transition-opacity ml-1 shrink-0"
                  title="Anular ítem"
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 p-2 pt-0">
        <button
          onClick={() => onPrintKitchen(group.orders)}
          title="Imprimir comanda para cocina"
          className="py-2.5 bg-amber-500/18 hover:bg-amber-500/28 active:scale-95 text-amber-100 border border-amber-400/30 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5"
        >
          <Printer className="w-3.5 h-3.5" />
          Imprimir
        </button>
        <button
          onClick={() => onBillTable(group.orders)}
          className="py-2.5 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 shadow-lg shadow-emerald-900/30"
        >
          <DollarSign className="w-3.5 h-3.5" />
          Pagar mesa completa
        </button>
      </div>
    </div>
  );
}

// ─── Incoming Order Status Badge ────────────────────────────────────────────
const ORDER_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  pending:    { label: 'Pendiente',  cls: 'bg-gray-700 text-gray-300' },
  confirmed:  { label: 'Confirmado', cls: 'bg-blue-600/60 text-blue-200' },
  preparing:  { label: 'Preparando', cls: 'bg-orange-600/60 text-orange-200' },
  ready:      { label: 'Listo ✓',   cls: 'bg-green-600/60 text-green-200' },
  on_the_way: { label: 'En camino', cls: 'bg-purple-600/60 text-purple-200' },
  delivered:  { label: 'Entregado', cls: 'bg-gray-600/60 text-gray-400' },
};

// ─── Incoming Order Card ──────────────────────────────────────────────────────
function IncomingOrderCard({
  order,
  onUpdateStatus,
  onLoadForPayment,
  onCancelOrder,
  cancelling,
  currencyInfo,
}: {
  order: IncomingOrder;
  onUpdateStatus: (orderId: string, status: string) => Promise<void>;
  onLoadForPayment?: (order: IncomingOrder) => Promise<void>;
  onCancelOrder?: (order: IncomingOrder) => Promise<void>;
  cancelling?: boolean;
  currencyInfo: ReturnType<typeof getCurrencyByCountry>;
}) {
  const minutes = useElapsedMinutes(order.created_at);
  const isDelivery = order.delivery_type === 'delivery';
  const statusBadge = ORDER_STATUS_BADGE[order.status] ?? ORDER_STATUS_BADGE.pending;
  const isDone = order.status === 'delivered';
  const [updating, setUpdating] = useState(false);
  const [loading, setLoading] = useState(false);

  async function handleAction(newStatus: string) {
    setUpdating(true);
    await onUpdateStatus(order.id, newStatus);
    setUpdating(false);
  }

  async function handleLoadForPayment() {
    if (!onLoadForPayment) return;
    setLoading(true);
    try {
      await onLoadForPayment(order);
    } finally {
      setLoading(false);
    }
  }

  async function handleCancelOrder() {
    if (!onCancelOrder) return;
    await onCancelOrder(order);
  }

  // Determine action button based on status + type
  let actionBtn: { label: string; status: string; cls: string } | null = null;
  if (isDelivery && order.status === 'ready') {
    actionBtn = { label: '🚗 Despachar', status: 'on_the_way', cls: 'bg-purple-600 hover:bg-purple-700' };
  } else if (isDelivery && order.status === 'on_the_way') {
    actionBtn = { label: '✅ Entregado', status: 'delivered', cls: 'bg-green-600 hover:bg-green-700' };
  } else if (!isDelivery && order.status === 'ready') {
    actionBtn = { label: '✅ Recogido', status: 'delivered', cls: 'bg-green-600 hover:bg-green-700' };
  }

  const showPaymentButton = order.status === 'pending';

  return (
    <div className={`pos-card border-2 rounded-xl p-3 flex flex-col gap-2 transition-all ${isDone ? 'border-white/10 opacity-60' : getUrgencyBorder(minutes)} text-xs`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1 min-w-0">
          <p className="font-black text-white text-sm">{order.order_number}</p>
          <p className="text-muted-foreground text-xs truncate">{order.customer_name}</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${statusBadge.cls}`}>
            {statusBadge.label}
          </span>
          <div className={`flex items-center gap-1 font-bold ${getTimerColor(minutes)}`}>
            <Clock className="w-3 h-3" />
            <span>{minutes}m</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 text-muted-foreground">
        {isDelivery ? (
          <>
            <Truck className="w-3 h-3 text-blue-400" />
            <span className="text-xs">A domicilio</span>
          </>
        ) : (
          <>
            <Store className="w-3 h-3 text-green-400" />
            <span className="text-xs">Para recoger</span>
          </>
        )}
      </div>

      {isDelivery && order.delivery_address && (
        <p className="text-muted-foreground text-xs truncate">📍 {order.delivery_address}</p>
      )}

      {order.items && order.items.length > 0 && (
        <div className="border-t border-gray-700 pt-2 space-y-0.5">
          {order.items.slice(0, 4).map((item, i) => (
            <p key={i} className="text-gray-300 text-xs">
              {(item.qty ?? item.quantity ?? 1)}× {item.name}
            </p>
          ))}
          {order.items.length > 4 && (
            <p className="text-muted-foreground text-xs">+{order.items.length - 4} más</p>
          )}
        </div>
      )}

      <div className="flex items-center justify-between text-muted-foreground">
        <a href={`tel:${order.customer_phone}`} className="text-xs text-blue-400 hover:underline">
          {order.customer_phone}
        </a>
        <span className="font-bold text-green-400">{formatPriceWithCurrency(order.total, currencyInfo.code, currencyInfo.locale)}</span>
      </div>

      {showPaymentButton && (
        <button
          onClick={handleLoadForPayment}
          disabled={loading}
          className="w-full py-2 rounded-lg bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white font-bold text-xs transition-all active:scale-95"
        >
          {loading ? '...' : '💳 Cargar para cobrar'}
        </button>
      )}

      {onCancelOrder && !isDone && (
        <button
          onClick={handleCancelOrder}
          disabled={cancelling}
          className="w-full py-2 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-400/30 disabled:opacity-50 text-red-100 font-bold text-xs transition-all active:scale-95"
        >
          {cancelling ? 'Anulando...' : 'Anular ticket'}
        </button>
      )}

      {actionBtn && (
        <button
          onClick={() => handleAction(actionBtn!.status)}
          disabled={updating}
          className={`w-full py-2 rounded-lg text-white font-bold text-xs transition-all active:scale-95 disabled:opacity-50 ${actionBtn.cls}`}
        >
          {updating ? '...' : actionBtn.label}
        </button>
      )}
    </div>
  );
}

export function POSTerminal({
  tenantId,
  tenantSlug,
  country = 'CO',
}: {
  tenantId: string;
  tenantSlug?: string;
  country?: string;
}) {
  const currencyInfo = getCurrencyByCountry(country);
  const hidePOSProductImages = tenantSlug === 'cafebarelcruce';
  const taxIncluded = isTaxIncludedCountry(country);

  // Initialize Supabase client once inside component for proper type compatibility
  const supabase = useMemo(() => createClient(), []);
  const cartClient = useMemo(() => createPOSCartClient(), []);
  const [cartAuthRequired, setCartAuthRequired] = useState(false);
  useEffect(() => {
    const required = () => setCartAuthRequired(true);
    window.addEventListener('eccofood:cart-auth-required', required);
    return () => window.removeEventListener('eccofood:cart-auth-required', required);
  }, []);
  const printReceiptPreferenceStorageKey = `eccofood-pos-print-receipt-${tenantId}`;

  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [productSearchOpen, setProductSearchOpen] = useState(false);
  const [quickActionsOpen, setQuickActionsOpen] = useState(false);
  const [showNewProduct, setShowNewProduct] = useState(false);
  const newlyCreatedProductsRef = useRef(new Map<string, MenuItem>());
  const [productOrderUnlocked, setProductOrderUnlocked] = useState(false);
  const [draggedProductId, setDraggedProductId] = useState<string | null>(null);
  const [dragOverProductId, setDragOverProductId] = useState<string | null>(null);
  const [savingProductOrder, setSavingProductOrder] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const quickActionsRef = useRef<HTMLDivElement>(null);
  const offlineBootstrapToastShownRef = useRef(false);
  const lastBootstrapFailureAtRef = useRef(0);
  const lastBootstrapSuccessAtRef = useRef(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [printReceiptAfterPayment, setPrintReceiptAfterPayment] = useState(() => {
    if (typeof window === 'undefined') return true;
    return localStorage.getItem(printReceiptPreferenceStorageKey) !== 'false';
  });
  const lastSaleReceiptRef = useRef<LastSaleReceipt | null>(null);
  const [discountCode, setDiscountCode] = useState('');
  const [discount, setDiscount] = useState(0);
  const [taxRate, setTaxRate] = useState(0);
  const [deliveryEnabled, setDeliveryEnabled] = useState(false);
  const [deliveryFee, setDeliveryFee] = useState(0);
  const [deliveryZones, setDeliveryZones] = useState<DeliveryZone[]>([]);
  const [selectedDeliveryZoneId, setSelectedDeliveryZoneId] = useState<string | null>(null);
  const [restaurantName, setRestaurantName] = useState('Restaurante');
  const [restaurantTimeZone, setRestaurantTimeZone] = useState(() => getRestaurantTimeZone({ tenantCountry: country }));
  const [restaurantOperatingHours, setRestaurantOperatingHours] = useState<unknown>(null);
  const [saleDateClock, setSaleDateClock] = useState(() => Date.now());
  const [restaurantPhone, setRestaurantPhone] = useState<string | null>(null);
  const [restaurantLogo, setRestaurantLogo] = useState<string | undefined>();

  // Nuevas características - Modo y selecciones
  const [posMode, setPosMode] = useState<POSMode>('simple');
  const [posOrderType, setPosOrderType] = useState<'takeaway' | 'pickup' | 'delivery'>('takeaway');
  const [selectedStaffId, setSelectedStaffId] = useState<string | null>(null);
  const [selectedStaffName, setSelectedStaffName] = useState<string>('');
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);
  const [selectedTableNumber, setSelectedTableNumber] = useState<number | null>(null);
  const [processingPayment, setProcessingPayment] = useState(false);
  const [printingPreBill, setPrintingPreBill] = useState(false);
  const [sendingToTable, setSendingToTable] = useState(false);
  const [tableCartSaving, setTableCartSaving] = useState(false);
  const [cartRecoveryRequired, setCartRecoveryRequired] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [offlinePendingCount, setOfflinePendingCount] = useState(0);
  const [syncingOffline, setSyncingOffline] = useState(false);

  // Receipt state
  const [pendingPaymentData, setPendingPaymentData] = useState<{
    amountPaid?: number;
  } | null>(null);
  const [paymentResetKey, setPaymentResetKey] = useState(0);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error'; duration?: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [installPromptEvent, setInstallPromptEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const posRootRef = useRef<HTMLDivElement>(null);
  const { wakeLockActive, activateWakeLock } = useWakeLock();
  const [showCashClosing, setShowCashClosing] = useState(false);
  const [showBillPayment, setShowBillPayment] = useState(false);
  const [billPaymentMethod, setBillPaymentMethod] = useState<BillPaymentMethod>('cash');
  const [cashClosingStats, setCashClosingStats] = useState<CashClosingStats | null>(null);
  const [offlineClosingPreview, setOfflineClosingPreview] = useState<OfflineCashClosingPreview | null>(null);
  const closingCacheWarmRef = useRef<{ tenantId: string; at: number } | null>(null);
  const closingTenantRef = useRef(tenantId);
  closingTenantRef.current = tenantId;
  useEffect(() => {
    setShowCashClosing(false); setCashClosingStats(null); setCashClosingMode(null); setOfflineClosingPreview(null);
  }, [tenantId]);
  const [cashClosingMode, setCashClosingMode] = useState<CashClosingMode | null>(null);
  const [pendingCashClosingStats, setPendingCashClosingStats] = useState<CashClosingStats | null>(null);
  const [closingLoading, setClosingLoading] = useState(false);
  const hasCashClosingStats = Boolean(cashClosingStats);
  const [registerInPreviousPeriod, setRegisterInPreviousPeriod] = useState(false);
  const [selectedPreviousSaleDate, setSelectedPreviousSaleDate] = useState('');
  const previousSaleDate = useMemo(() => {
    try { return getPreviousPOSSaleDate(restaurantTimeZone, new Date(saleDateClock)); }
    catch { return null; }
  }, [restaurantTimeZone, saleDateClock]);
  const previousSaleDateLabel = selectedPreviousSaleDate && registerInPreviousPeriod
    ? selectedPreviousSaleDate.split('-').reverse().join('/')
    : previousSaleDate?.label || 'Fecha no disponible';
  const [todayReservations, setTodayReservations] = useState<ReservationSummary[]>([]);

  // Incoming Orders for delivery/pickup
  const [incomingOrders, setIncomingOrders] = useState<IncomingOrder[]>([]);
  const [showIncomingPanel, setShowIncomingPanel] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(true);
  // Dine-in orders from comandero
  const [dineInOrders, setDineInOrders] = useState<DineInOrder[]>([]);
  const [showDineInPanel, setShowDineInPanel] = useState(false);
  // Find & Pay mode
  const [showFindPayPanel, setShowFindPayPanel] = useState(false);
  const [loadedOrderId, setLoadedOrderId] = useState<string | null>(null);
  const [loadedOrderContext, setLoadedOrderContext] = useState<LoadedOrderContext | null>(null);
  const [loadedOrderIds, setLoadedOrderIds] = useState<string[]>([]);
  const [billingOrderIds, setBillingOrderIds] = useState<string[]>([]);
  const { current: currentTableOrders, previous: previousTableOrders } = useMemo(() =>
    partitionPOSTableOrders(dineInOrders, {
      timeZone: restaurantTimeZone,
      operatingHours: restaurantOperatingHours,
      now: new Date(saleDateClock),
    }), [dineInOrders, restaurantTimeZone, restaurantOperatingHours, saleDateClock]);
  const loadedPreviousTableOrder = previousTableOrders.find(order => billingOrderIds.includes(order.id));
  const [loadedTableBaseCart, setLoadedTableBaseCart] = useState<CartItem[] | null>(null);
  const [expandedTable, setExpandedTable] = useState<number | null>(null);
  const [tip, setTip] = useState(0);
  const [showTipKeyboard, setShowTipKeyboard] = useState(false);
  const [manualItemName, setManualItemName] = useState<string | null>(null);
  const [showManualItemPriceKeyboard, setShowManualItemPriceKeyboard] = useState(false);
  const [touchTextRequest, setTouchTextRequest] = useState<TouchTextRequest | null>(null);
  const [touchTextValue, setTouchTextValue] = useState('');
  const [heldAccounts, setHeldAccounts] = useState<HeldPOSAccount[]>([]);
  const [showHeldAccountsPanel, setShowHeldAccountsPanel] = useState(false);
  const [splitBillMode, setSplitBillMode] = useState(false);
  const [splitSelections, setSplitSelections] = useState<SplitSelection>({});
  const [mesasView, setMesasView] = useState<'list' | 'map' | 'previous'>('map');
  const lastSaleReceiptStorageKey = `eccofood-pos-last-sale-receipt-${tenantId}`;
  const [allTables, setAllTables] = useState<RestaurantTable[]>([]);
  const [androidTapToPayAvailable, setAndroidTapToPayAvailable] = useState(false);
  const [orderNotification, setOrderNotification] = useState<{
    tableNumber: number | null;
    waiter: string | null;
    items: string[];
  } | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const knownOrderIds = useRef(new Set<string>());
  const knownDineInOrderIds = useRef(new Set<string>());
  const firstDineInFetchDone = useRef(false);
  const cashClosingRefreshInFlightRef = useRef(false);
  const paymentInFlightRef = useRef(false);
  const sendToTableInFlightRef = useRef(false);
  const tableCartSyncInFlightRef = useRef(false);
  const tableCartSyncVersionRef = useRef(0);
  const touchTextResolverRef = useRef<((value: string | null) => void) | null>(null);
  const pendingTableCartSyncRef = useRef<{
    nextCart: CartItem[];
    successMessage: string;
    version: number;
  } | null>(null);
  const optimisticTableOrderIdsRef = useRef(new Map<number, string>());
  const latestTableSyncStateRef = useRef<{
    cart: CartItem[];
    dineInOrders: DineInOrder[];
    billingOrderIds: string[];
    loadedTableBaseCart: CartItem[] | null;
    selectedTableNumber: number | null;
  }>({
    cart: [],
    dineInOrders: [],
    billingOrderIds: [],
    loadedTableBaseCart: null,
    selectedTableNumber: null,
  });
  const menuDataFetchInFlightRef = useRef(false);
  const incomingOrdersFetchInFlightRef = useRef(false);
  const dineInPanelVisibleRef = useRef(showDineInPanel);
  const dineInOrdersFetchInFlightRef = useRef(false);
  const dineInMutationVersionRef = useRef(0);
  const dineInRefreshRequestedRef = useRef(false);
  const mutedDineInOrderIdsRef = useRef(new Set<string>());
  const mutedDineInTablesUntilRef = useRef(new Map<number, number>());
  const locallyClosedDineInOrderIdsRef = useRef(new Map<string, number>());
  const autoPrintedReceiptIdsRef = useRef(new Map<string, number>());
  const notificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const csrfTokenRef = useRef<string>('');
  const cartRestoredRef = useRef(false);
  const previousCartLengthRef = useRef(0);
  const cartRemoteSyncTimerRef = useRef<number | null>(null);
  const cartRemoteSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const cartRemoteSyncVersionRef = useRef(0);
  const cartRestoreVersionRef = useRef(0);
  const restoredStaffTenantRef = useRef<string | null>(null);
  const warmedReceiptPrinterIdRef = useRef<string | null>(null);
  const pendingCashClosingFetchInFlightRef = useRef(false);
  const pendingCashClosingRequestSeqRef = useRef(0);
  const pendingCashClosingAbortRef = useRef<AbortController | null>(null);
  const pendingCashClosingNextRefreshRef = useRef(0);
  const reservationsFetchInFlightRef = useRef(false);
  const offlineSyncInFlightRef = useRef(false);
  const offlineSyncRetry = useMemo(() => createPOSBackgroundRetry(), [tenantId]);
  const canRegisterInPreviousPeriod =
    Boolean(previousSaleDate) && !loadedOrderId && billingOrderIds.length === 0 && !selectedTableId && !splitBillMode;

  const enqueueCartRemoteSync = useCallback((operation: () => Promise<unknown>) => {
    const run = cartRemoteSyncQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        await operation();
      });

    cartRemoteSyncQueueRef.current = run.catch(() => undefined);
    return run;
  }, []);

  const invalidatePendingCartSync = useCallback(() => {
    cartRemoteSyncVersionRef.current += 1;
    cartRestoreVersionRef.current += 1;
    if (typeof window !== 'undefined') {
      localStorage.setItem(`pos-cart-cleared-${tenantId}`, String(Date.now()));
      localStorage.removeItem(`pos-cart-state-${tenantId}`);
    }
    if (typeof window !== 'undefined' && cartRemoteSyncTimerRef.current !== null) {
      window.clearTimeout(cartRemoteSyncTimerRef.current);
      cartRemoteSyncTimerRef.current = null;
    }
  }, [tenantId]);

  const invalidatePendingTableCartSync = useCallback(() => {
    tableCartSyncVersionRef.current += 1;
    pendingTableCartSyncRef.current = null;
    setTableCartSaving(false);
  }, []);

  useEffect(() => {
    latestTableSyncStateRef.current = {
      cart,
      dineInOrders,
      billingOrderIds,
      loadedTableBaseCart,
      selectedTableNumber,
    };
  }, [billingOrderIds, cart, dineInOrders, loadedTableBaseCart, selectedTableNumber]);

  const persistHeldAccounts = useCallback((nextAccounts: HeldPOSAccount[]) => {
    setHeldAccounts(nextAccounts);
    if (typeof window === 'undefined') return;

    const storageKey = `pos-held-accounts-${tenantId}`;
    if (nextAccounts.length > 0) {
      localStorage.setItem(storageKey, JSON.stringify(nextAccounts));
    } else {
      localStorage.removeItem(storageKey);
    }
  }, [tenantId]);

  const handlePrintReceiptPreferenceChange = useCallback((nextValue: boolean) => {
    setPrintReceiptAfterPayment(nextValue);
    if (typeof window === 'undefined') return;
    localStorage.setItem(printReceiptPreferenceStorageKey, nextValue ? 'true' : 'false');
  }, [printReceiptPreferenceStorageKey]);

  const getFreshCSRFToken = useCallback(async (forceRefresh = false) => {
    if (!forceRefresh && isCSRFTokenFresh(csrfTokenRef.current)) {
      return csrfTokenRef.current;
    }

    csrfTokenRef.current = await fetchPOSSecurityToken();
    return csrfTokenRef.current;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setPrintReceiptAfterPayment(localStorage.getItem(printReceiptPreferenceStorageKey) !== 'false');
  }, [printReceiptPreferenceStorageKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPromptEvent(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setInstallPromptEvent(null);
      setToast({ message: 'TPV instalado en este ordenador', type: 'success' });
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    try {
      const savedAccounts = localStorage.getItem(`pos-held-accounts-${tenantId}`);
      if (!savedAccounts) {
        setHeldAccounts([]);
        return;
      }

      const parsed = JSON.parse(savedAccounts);
      const validAccounts = Array.isArray(parsed)
        ? parsed.filter((account): account is HeldPOSAccount =>
            Boolean(account)
            && typeof account.id === 'string'
            && Array.isArray(account.items)
          )
        : [];
      setHeldAccounts(validAccounts);
    } catch (error) {
      console.error('Error restoring held POS accounts:', error);
      setHeldAccounts([]);
    }
  }, [tenantId]);

  useEffect(() => {
    if (restoredStaffTenantRef.current === tenantId) return;
    restoredStaffTenantRef.current = tenantId;

    const loggedStaff = getLoggedStaffFromBrowser(tenantId);
    if (loggedStaff.staffId && !selectedStaffId) setSelectedStaffId(loggedStaff.staffId);
    if (loggedStaff.staffName && !selectedStaffName) setSelectedStaffName(loggedStaff.staffName);
  }, [tenantId, selectedStaffId, selectedStaffName]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    try {
      const storedReceipt = localStorage.getItem(lastSaleReceiptStorageKey);
      const parsedReceipt = storedReceipt ? JSON.parse(storedReceipt) : null;
      if (parsedReceipt?.orderId && Array.isArray(parsedReceipt.items)) {
        lastSaleReceiptRef.current = parsedReceipt;
      } else {
        lastSaleReceiptRef.current = null;
      }
    } catch {
      lastSaleReceiptRef.current = null;
    }
  }, [lastSaleReceiptStorageKey]);

  const rememberLastSaleReceipt = useCallback((receipt: ReceiptData) => {
    const nextReceipt: LastSaleReceipt = {
      ...receipt,
      openCashDrawer: false,
      savedAt: new Date().toISOString(),
    };

    lastSaleReceiptRef.current = nextReceipt;

    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(lastSaleReceiptStorageKey, JSON.stringify(nextReceipt));
    } catch (error) {
      console.warn('No se pudo guardar el ultimo recibo:', error);
    }
  }, [lastSaleReceiptStorageKey]);

  const fetchReceiptPrinterSettings = useCallback(async () => {
    const printerSettingsKey = `eccofood-pos-printer-settings-${tenantId}`;
    let cachedSettings: any = null;

    if (typeof window !== 'undefined') {
      try {
        const storedSettings = localStorage.getItem(printerSettingsKey);
        cachedSettings = storedSettings ? JSON.parse(storedSettings) : null;
      } catch {
        cachedSettings = null;
      }
    }

    if (cachedSettings?.default_receipt_printer_id) return cachedSettings;

    const result = await supabase
      .from('restaurant_settings')
      .select('default_receipt_printer_id, kitchen_printer_id, printer_auto_print, display_name, phone')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (result.error) throw new Error(result.error.message);
    if (result.data?.default_receipt_printer_id && typeof window !== 'undefined') {
      localStorage.setItem(printerSettingsKey, JSON.stringify(result.data));
    }

    return result.data;
  }, [supabase, tenantId]);

  const reprintLastSaleReceipt = useCallback(async () => {
    const receipt = lastSaleReceiptRef.current;
    if (!receipt) {
      setToast({ message: 'Todavia no hay un ultimo recibo para imprimir', type: 'error' });
      return;
    }

    try {
      const settings = await fetchReceiptPrinterSettings();
      if (!settings?.default_receipt_printer_id) {
        setToast({ message: 'No hay impresora de recibos configurada', type: 'error' });
        return;
      }

      await printReceipt(tenantId, settings.default_receipt_printer_id, {
        ...receipt,
        restaurantName: receipt.restaurantName || settings.display_name || restaurantName,
        restaurantPhone: receipt.restaurantPhone ?? settings.phone ?? restaurantPhone,
        openCashDrawer: false,
      });

      setToast({ message: `Recibo ${receipt.orderNumber || 'POS'} reimpreso`, type: 'success' });
    } catch (error) {
      setToast({
        message: `No se pudo reimprimir el recibo: ${error instanceof Error ? error.message : String(error)}`,
        type: 'error',
      });
    }
  }, [fetchReceiptPrinterSettings, restaurantName, restaurantPhone, tenantId]);

  useEffect(() => {
    if (cart.length === 0 || !printReceiptAfterPayment) {
      warmedReceiptPrinterIdRef.current = null;
      return;
    }

    let cancelled = false;

    void fetchReceiptPrinterSettings()
      .then((settings) => {
        const printerId = settings?.default_receipt_printer_id;
        if (cancelled || !printerId || warmedReceiptPrinterIdRef.current === printerId) return;
        warmedReceiptPrinterIdRef.current = printerId;
        void preloadPrinterForPrint(tenantId, printerId).catch(() => {
          if (warmedReceiptPrinterIdRef.current === printerId) {
            warmedReceiptPrinterIdRef.current = null;
          }
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [cart.length, fetchReceiptPrinterSettings, printReceiptAfterPayment, tenantId]);

  const refreshPendingCashClosing = useCallback(async (force = false) => {
    if (!isOnline) return;
    if (!force && (document.visibilityState !== 'visible' || pendingCashClosingFetchInFlightRef.current || Date.now() < pendingCashClosingNextRefreshRef.current)) return;

    // A forced refresh after saving a closing supersedes the previous read.
    pendingCashClosingAbortRef.current?.abort();
    const controller = new AbortController();
    pendingCashClosingAbortRef.current = controller;

    const requestSeq = ++pendingCashClosingRequestSeqRef.current;

    try {
      pendingCashClosingFetchInFlightRef.current = true;
      const stats = await fetchPendingCashClosingStats(tenantId, controller.signal);
      if (requestSeq === pendingCashClosingRequestSeqRef.current) {
        setPendingCashClosingStats(stats);
        pendingCashClosingNextRefreshRef.current = Date.now() + 30_000;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        pendingCashClosingNextRefreshRef.current = Date.now() + 60_000;
        console.error('Error checking pending cash closing:', error);
      }
    } finally {
      if (requestSeq === pendingCashClosingRequestSeqRef.current) {
        pendingCashClosingFetchInFlightRef.current = false;
      }
    }
  }, [isOnline, tenantId]);

  useEffect(() => {
    pendingCashClosingNextRefreshRef.current = 0;
    return () => {
      pendingCashClosingRequestSeqRef.current++;
      pendingCashClosingAbortRef.current?.abort();
      pendingCashClosingFetchInFlightRef.current = false;
    };
  }, [tenantId]);

  const refreshOpenCashClosingStats = useCallback(async () => {
    if (!isOnline || !showCashClosing || offlineClosingPreview || cashClosingRefreshInFlightRef.current) return;

    cashClosingRefreshInFlightRef.current = true;
    try {
      const nextStats = cashClosingMode === 'pending'
        ? await fetchPendingCashClosingStats(tenantId)
        : await fetchCurrentCashClosingStats(tenantId);

      if (closingTenantRef.current !== tenantId) return;
      if (nextStats) {
        setCashClosingStats((currentStats) => currentStats ? nextStats : currentStats);
        if (cashClosingMode === 'pending') setPendingCashClosingStats(nextStats);
      } else if (cashClosingMode === 'pending') {
        setCashClosingStats(null);
        setShowCashClosing(false);
        setCashClosingMode(null);
        setToast({ message: 'El cierre pendiente ya no tiene ventas por cerrar', type: 'success' });
        setPendingCashClosingStats(null);
      }
    } catch (error) {
      console.error('Error refreshing open cash closing stats:', error);
    } finally {
      cashClosingRefreshInFlightRef.current = false;
    }
  }, [cashClosingMode, isOnline, offlineClosingPreview, showCashClosing, tenantId]);

  // One bounded snapshot when opening/reconnecting the TPV, never one read per sale.
  useEffect(() => {
    if (loading || !isOnline || !navigator.onLine) return;
    if (closingCacheWarmRef.current?.tenantId === tenantId && Date.now() - closingCacheWarmRef.current.at < 60_000) return;
    closingCacheWarmRef.current = { tenantId, at: Date.now() };
    void fetchCurrentCashClosingStats(tenantId).catch(() => {});
  }, [loading, isOnline, tenantId]);

  const refreshOfflinePendingCount = useCallback(async () => {
    try {
      setOfflinePendingCount(await countPendingPOSOrders(tenantId));
    } catch (error) {
      console.error('Error counting offline POS orders:', error);
    }
  }, [tenantId]);

  const refreshTodayReservations = useCallback(async () => {
    if (!isOnline || document.visibilityState !== 'visible' || reservationsFetchInFlightRef.current) return;

    try {
      reservationsFetchInFlightRef.current = true;
      const today = new Date().toISOString().slice(0, 10);
      const { data, error } = await supabase
        .from('reservations')
        .select('id, customer_name, party_size, reservation_time, status')
        .eq('tenant_id', tenantId)
        .eq('reservation_date', today)
        .in('status', ['pending', 'confirmed'])
        .order('reservation_time', { ascending: true })
        .retry(false)
        .abortSignal(AbortSignal.timeout(8_000));

      if (error) throw error;
      setTodayReservations((data || []) as ReservationSummary[]);
    } catch (error) {
      console.error('Error checking POS reservations:', error);
      setTodayReservations([]);
    } finally {
      reservationsFetchInFlightRef.current = false;
    }
  }, [isOnline, supabase, tenantId]);

  useEffect(() => {
    const deferred = createDeferredVisibleRefresh(() => { void refreshPendingCashClosing(); }, 1000);
    const refreshWhenVisible = deferred.schedule;

    void refreshPendingCashClosing();
    const polling = window.setInterval(refreshWhenVisible, CASH_CLOSING_REFRESH_FALLBACK_MS);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);

    return () => {
      deferred.cancel();
      window.clearInterval(polling);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
    };
  }, [refreshPendingCashClosing]);

  useEffect(() => {
    if (!canRegisterInPreviousPeriod && registerInPreviousPeriod) {
      setRegisterInPreviousPeriod(false);
    }
  }, [canRegisterInPreviousPeriod, registerInPreviousPeriod]);

  useEffect(() => {
    const refreshDate = () => {
      if (document.visibilityState === 'visible') setSaleDateClock(Date.now());
    };
    const timer = window.setInterval(refreshDate, 60_000);
    window.addEventListener('focus', refreshDate);
    document.addEventListener('visibilitychange', refreshDate);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshDate);
      document.removeEventListener('visibilitychange', refreshDate);
    };
  }, []);

  useEffect(() => {
    if (!isOnline || !showCashClosing || !hasCashClosingStats) return;

    const refreshVisibleClosing = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshOpenCashClosingStats();
    };
    const deferred = createDeferredVisibleRefresh(refreshVisibleClosing, 1200);
    const refreshWhenVisible = deferred.schedule;

    const subscription = supabase
      .channel(`cash-closing-orders:${tenantId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders', filter: `tenant_id=eq.${tenantId}` },
        refreshVisibleClosing
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders', filter: `tenant_id=eq.${tenantId}` },
        refreshVisibleClosing
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'orders', filter: `tenant_id=eq.${tenantId}` },
        refreshVisibleClosing
      )
      .subscribe();

    const polling = window.setInterval(refreshVisibleClosing, CASH_CLOSING_REFRESH_FALLBACK_MS);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);

    return () => {
      deferred.cancel();
      window.clearInterval(polling);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
      subscription.unsubscribe();
    };
  }, [hasCashClosingStats, isOnline, refreshOpenCashClosingStats, showCashClosing, supabase, tenantId]);

  useEffect(() => {
    if (!deliveryEnabled && posOrderType === 'delivery') {
      setPosOrderType('takeaway');
    }
  }, [deliveryEnabled, posOrderType]);

  const deliveryOptions = useMemo(() => {
    if (deliveryZones.length > 0) return deliveryZones;
    return deliveryFee > 0
      ? [{ id: 'default', name: 'Tarifa general', fee: deliveryFee, min_order: 0 }]
      : [];
  }, [deliveryFee, deliveryZones]);

  const selectedDeliveryZone = useMemo(
    () => deliveryOptions.find((zone) => zone.id === selectedDeliveryZoneId) || null,
    [deliveryOptions, selectedDeliveryZoneId]
  );

  useEffect(() => {
    if (!deliveryEnabled || posOrderType !== 'delivery') {
      setSelectedDeliveryZoneId(null);
      return;
    }
    if (selectedDeliveryZoneId && !deliveryOptions.some((zone) => zone.id === selectedDeliveryZoneId)) {
      setSelectedDeliveryZoneId(null);
    }
  }, [deliveryEnabled, deliveryOptions, posOrderType, selectedDeliveryZoneId]);

  const syncOfflineSales = useCallback(async (showToast = false) => {
    if (offlineSyncInFlightRef.current || !offlineSyncRetry.begin(showToast)) return;

    offlineSyncInFlightRef.current = true;
    setSyncingOffline(true);
    let success = false;
    try {
      // Checking an empty queue needs no cloud, security token or catalog read.
      const remaining = await countPendingPOSOrders(tenantId);
      setOfflinePendingCount(remaining);
      if (remaining === 0) {
        success = true;
        return;
      }
      if (!(await canReachPOSCloud(tenantId, { force: showToast }))) {
        setIsOnline(false);
        if (showToast) setToast({ message: 'El servidor sigue sin responder. Las ventas locales se conservan.', type: 'error' });
        return;
      }
      setIsOnline(true);
      const csrfToken = await getFreshCSRFToken();

      const result = await syncOfflinePOSOrders(tenantId, csrfToken);
      setOfflinePendingCount(result.remaining);
      success = result.errors.length === 0;

      if (showToast && result.synced > 0) {
        setToast({
          message: `${result.synced} venta${result.synced > 1 ? 's' : ''} offline sincronizada${result.synced > 1 ? 's' : ''}`,
          type: result.errors.length > 0 ? 'error' : 'success',
        });
      } else if (showToast && result.errors.length > 0) {
        setToast({
          message: result.errors[0] || 'No se pudieron sincronizar las ventas offline todavia',
          type: 'error',
        });
      }
    } catch (error) {
      console.error('Error syncing offline sales:', error);
      if (showToast) {
        setToast({
          message: 'No se pudieron sincronizar las ventas offline todavia',
          type: 'error',
        });
      }
    } finally {
      offlineSyncRetry.complete(success);
      setSyncingOffline(false);
      offlineSyncInFlightRef.current = false;
    }
  }, [tenantId, getFreshCSRFToken, offlineSyncRetry]);

  // Initialize audio — called on first user interaction to satisfy autoplay policy
  const initAudio = useCallback(() => {
    if (!audioCtxRef.current) {
      try {
        audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
      } catch (_) {}
    }
  }, []);

  const playNewOrderSound = useCallback(async () => {
    if (!soundEnabled) return;
    initAudio();
    const ctx = audioCtxRef.current;
    if (!ctx) return;

    // Resume suspended context (browser autoplay policy blocks audio until first interaction)
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch (_) { return; }
    }

    const tone = (start: number, freq: number, dur: number, vol = 0.5) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = freq;
      osc.type = 'sine';
      gain.gain.setValueAtTime(vol, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.start(start);
      osc.stop(start + dur);
    };

    // 3-tone chime: low → mid → high, clearly audible
    const t = ctx.currentTime;
    tone(t,        660, 0.3);
    tone(t + 0.32, 880, 0.3);
    tone(t + 0.64, 1100, 0.4);
  }, [soundEnabled, initAudio]);

  const connectivityStateRef = useRef({
    isOnline, offlinePendingCount, refreshTodayReservations, refreshPendingCashClosing, syncOfflineSales,
  });
  useEffect(() => {
    connectivityStateRef.current = {
      isOnline, offlinePendingCount, refreshTodayReservations, refreshPendingCashClosing, syncOfflineSales,
    };
  }, [isOnline, offlinePendingCount, refreshTodayReservations, refreshPendingCashClosing, syncOfflineSales]);

  // Restore the cart only at startup, never when connectivity changes.
  useEffect(() => {
    getFreshCSRFToken(true).catch(() => {});
    fetchMenuData();
    restoreCart();
    refreshOfflinePendingCount();
    connectivityStateRef.current.refreshTodayReservations();
  }, [tenantId, getFreshCSRFToken, refreshOfflinePendingCount]);

  useEffect(() => {
    if (!tenantId || !isOnline) return;

    let refreshTimer: number | null = null;
    const scheduleMenuRefresh = () => {
      if (document.visibilityState !== 'visible') return;
      if (lastBootstrapFailureAtRef.current && Date.now() - lastBootstrapFailureAtRef.current < POS_BOOTSTRAP_FAILURE_BACKOFF_MS) {
        return;
      }
      if (refreshTimer) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void fetchMenuData();
      }, 250);
    };

    const deferred = createDeferredVisibleRefresh(() => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastBootstrapSuccessAtRef.current < 30_000) return;
      scheduleMenuRefresh();
    }, 1500);
    const refreshWhenVisible = deferred.schedule;

    const subscription = supabase
      .channel(`pos-menu-refresh:${tenantId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'menu_items', filter: `tenant_id=eq.${tenantId}` },
        scheduleMenuRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'menu_categories', filter: `tenant_id=eq.${tenantId}` },
        scheduleMenuRefresh
      )
      .subscribe();

    const polling = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      scheduleMenuRefresh();
    }, POS_MENU_REFRESH_FALLBACK_MS);

    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);

    return () => {
      deferred.cancel();
      window.clearInterval(polling);
      if (refreshTimer) window.clearTimeout(refreshTimer);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      subscription.unsubscribe();
    };
  }, [isOnline, supabase, tenantId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const checkBridge = () => {
      setAndroidTapToPayAvailable(typeof window.EccofoodAndroidTapToPay?.payTable === 'function');
    };

    const handleTapToPayResult = (event: Event) => {
      const detail = (event as CustomEvent<{ success?: boolean; error?: string }>).detail || {};
      setProcessingPayment(false);

      if (detail.success) {
        invalidatePendingCartSync();
        invalidatePendingTableCartSync();
        setToast({ message: 'Mesa pagada con Tap to Pay', type: 'success' });
        setCart([]);
        setBillingOrderIds([]);
        setSelectedTableId(null);
        setSelectedTableNumber(null);
        setSelectedStaffId(null);
        setSelectedStaffName('');
        setPosMode('simple');
        localStorage.removeItem(`pos-cart-state-${tenantId}`);
        localStorage.removeItem(`pos-cart-${tenantId}`);
        localStorage.removeItem(`pos-discount-${tenantId}`);
        localStorage.removeItem(`pos-discount-code-${tenantId}`);
        void enqueueCartRemoteSync(() => abandonCart(tenantId, cartClient)).catch((cartError) => {
          console.warn('POS cart cleanup after Tap to Pay failed:', cartError);
        });
        fetchDineInOrders();
        return;
      }

      setToast({ message: detail.error || 'No se pudo cobrar con Tap to Pay', type: 'error' });
    };

    checkBridge();
    window.addEventListener('eccofood-android-ready', checkBridge);
    window.addEventListener('eccofood-tap-to-pay-result', handleTapToPayResult as EventListener);

    return () => {
      window.removeEventListener('eccofood-android-ready', checkBridge);
      window.removeEventListener('eccofood-tap-to-pay-result', handleTapToPayResult as EventListener);
    };
  }, [enqueueCartRemoteSync, invalidatePendingCartSync, invalidatePendingTableCartSync, cartClient, tenantId]);

  useEffect(() => {
    if (!isOnline) return;

    const interval = window.setInterval(refreshTodayReservations, 60000);
    return () => window.clearInterval(interval);
  }, [isOnline, refreshTodayReservations]);

  // Keep one recovery loop: changing connection state must not start another probe.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    let cancelled = false;
    let refreshAfterReconnectInFlight = false;

    const refreshAfterReconnect = async (showToast: boolean) => {
      if (refreshAfterReconnectInFlight) return;
      if (!navigator.onLine) {
        setIsOnline(false);
        return;
      }
      refreshAfterReconnectInFlight = true;

      try {
        const reachable = await canReachPOSCloud(tenantId);
        if (cancelled) return;

        const wasOnline = connectivityStateRef.current.isOnline;
        setIsOnline(reachable);
        if (!reachable) return;

        // A pending upload is not a reconnect. Do not reload six catalog
        // tables and closing statistics on every retry of the same sale.
        await Promise.all([
          ...(!wasOnline ? [
            fetchMenuData(),
            connectivityStateRef.current.refreshTodayReservations(),
            connectivityStateRef.current.refreshPendingCashClosing(),
          ] : []),
          connectivityStateRef.current.syncOfflineSales(showToast),
        ]);
      } finally {
        refreshAfterReconnectInFlight = false;
      }
    };

    const updateOnlineState = () => {
      if (!navigator.onLine) {
        setIsOnline(false);
        return;
      }

      void refreshAfterReconnect(false);
    };

    const handleOnline = () => {
      void refreshAfterReconnect(true);
    };
    const handleReturn = () => {
      const state = connectivityStateRef.current;
      if (document.visibilityState === 'visible' && (!state.isOnline || state.offlinePendingCount > 0)) updateOnlineState();
    };

    updateOnlineState();
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', updateOnlineState);
    window.addEventListener('focus', handleReturn);
    document.addEventListener('visibilitychange', handleReturn);
    const connectivityPolling = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const state = connectivityStateRef.current;
      if (!navigator.onLine || state.offlinePendingCount > 0 || !state.isOnline) {
        void refreshAfterReconnect(false);
      }
    }, POS_CONNECTIVITY_POLLING_MS);

    return () => {
      cancelled = true;
      window.clearInterval(connectivityPolling);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', updateOnlineState);
      window.removeEventListener('focus', handleReturn);
      document.removeEventListener('visibilitychange', handleReturn);
    };
  }, [tenantId]);

  // Listen for fullscreen changes
  useEffect(() => {
    const handleFullscreenChange = () => {
      const isNowFullscreen = !!document.fullscreenElement;
      setIsFullscreen(isNowFullscreen);
      if (isNowFullscreen && document.fullscreenElement === document.documentElement) {
        document.documentElement.setAttribute('data-pos-fullscreen', 'true');
      } else {
        document.documentElement.removeAttribute('data-pos-fullscreen');
      }
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.documentElement.removeAttribute('data-pos-fullscreen');
    };
  }, []);

  // Cleanup fullscreen state when component unmounts
  useEffect(() => {
    return () => {
      // Remove fullscreen attribute when navigating away from POS
      document.documentElement.removeAttribute('data-pos-fullscreen');
      // Exit fullscreen if still active
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {
          // Ignore errors if fullscreen exit fails
        });
      }
    };
  }, []);

  async function toggleFullscreen() {
    try {
      if (!isFullscreen && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      } else if (isFullscreen && document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch (error) {
      console.error('Fullscreen error:', error);
    }
  }

  function downloadPOSShortcut() {
    const origin = window.location.origin;
    const posPath = tenantSlug || tenantId;
    const posUrl = `${origin}/${posPath}/staff/pos`;
    const iconUrl = `${origin}/favicon.ico?v=eccofood-tpv-20260720`;
    const safeRestaurantName = restaurantName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9-_ ]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 42) || 'Restaurante';
    const shortcutName = `Eccofood TPV - ${safeRestaurantName}.lnk`;
    const encodeBase64 = (value: string) =>
      btoa(unescape(encodeURIComponent(value)));
    const userAgent = window.navigator.userAgent.toLowerCase();
    const preferredBrowser = userAgent.includes('firefox')
      ? 'firefox'
      : userAgent.includes('edg/')
        ? 'edge'
        : userAgent.includes('chrome')
          ? 'chrome'
          : 'auto';
    const installer = [
      '@echo off',
      'setlocal',
      'echo Instalando app del TPV en el Escritorio...',
      'echo.',
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = \'Stop\'; $url = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' + encodeBase64(posUrl) + '\')); $iconUrl = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' + encodeBase64(iconUrl) + '\')); $name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' + encodeBase64(shortcutName) + '\')); $preferred = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' + encodeBase64(preferredBrowser) + '\')); $chromePaths = @((Join-Path ${env:ProgramFiles(x86)} \'Google\\Chrome\\Application\\chrome.exe\'), (Join-Path $env:ProgramFiles \'Google\\Chrome\\Application\\chrome.exe\'), (Join-Path $env:LOCALAPPDATA \'Google\\Chrome\\Application\\chrome.exe\')); $edgePaths = @((Join-Path ${env:ProgramFiles(x86)} \'Microsoft\\Edge\\Application\\msedge.exe\'), (Join-Path $env:ProgramFiles \'Microsoft\\Edge\\Application\\msedge.exe\'), (Join-Path $env:LOCALAPPDATA \'Microsoft\\Edge\\Application\\msedge.exe\')); $firefoxPaths = @((Join-Path $env:ProgramFiles \'Mozilla Firefox\\firefox.exe\'), (Join-Path ${env:ProgramFiles(x86)} \'Mozilla Firefox\\firefox.exe\'), (Join-Path $env:LOCALAPPDATA \'Mozilla Firefox\\firefox.exe\')); function Existing($paths) { @($paths | Where-Object { $_ -and (Test-Path $_) }) }; $browserPaths = @(); if ($preferred -eq \'firefox\') { $browserPaths += Existing $firefoxPaths; $browserPaths += Existing $chromePaths; $browserPaths += Existing $edgePaths } elseif ($preferred -eq \'edge\') { $browserPaths += Existing $edgePaths; $browserPaths += Existing $chromePaths; $browserPaths += Existing $firefoxPaths } elseif ($preferred -eq \'chrome\') { $browserPaths += Existing $chromePaths; $browserPaths += Existing $edgePaths; $browserPaths += Existing $firefoxPaths } else { $browserPaths += Existing $chromePaths; $browserPaths += Existing $edgePaths; $browserPaths += Existing $firefoxPaths }; $browser = $browserPaths | Select-Object -First 1; if (-not $browser) { throw \'No se encontro Chrome, Edge ni Firefox.\' }; $installDir = Join-Path $env:LOCALAPPDATA \'EccofoodTPV\'; New-Item -ItemType Directory -Force -Path $installDir | Out-Null; $iconPath = Join-Path $installDir \'eccofood-tpv-eccofood.ico\'; try { Invoke-WebRequest -Uri $iconUrl -OutFile $iconPath -UseBasicParsing -TimeoutSec 20 } catch { $iconPath = $browser }; $desktop = [Environment]::GetFolderPath(\'Desktop\'); $path = Join-Path $desktop $name; $oldUrlPath = Join-Path $desktop ($name -replace \'\\.lnk$\', \'.url\'); if (Test-Path $oldUrlPath) { Remove-Item -LiteralPath $oldUrlPath -Force }; $shell = New-Object -ComObject WScript.Shell; $shortcut = $shell.CreateShortcut($path); $shortcut.TargetPath = $browser; $isFirefox = (Split-Path $browser -Leaf).ToLower() -eq \'firefox.exe\'; if ($isFirefox) { $shortcut.Arguments = \'\"\' + $url + \'\"\' } else { $shortcut.Arguments = \'--app=\"\' + $url + \'\" --no-first-run\' }; $shortcut.WorkingDirectory = Split-Path $browser; $shortcut.IconLocation = $iconPath + \',0\'; $shortcut.Description = \'Eccofood TPV\'; $shortcut.Save(); Write-Host \'App creada:\' $path; Write-Host \'Navegador usado:\' $browser; Start-Process $path"',
      'echo.',
      'echo Si Windows pregunto por permisos, acepta para crear la app.',
      'echo Ya puedes abrir el TPV como ventana de aplicacion desde el Escritorio.',
      'pause',
    ].join('\r\n');
    const blob = new Blob([installer], { type: 'application/x-msdownload' });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = `Instalar-TPV-${safeRestaurantName}-en-Escritorio.cmd`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
    setToast({ message: 'Instalador descargado. Abre el .cmd para crear la app del TPV en el Escritorio.', type: 'success' });
  }

  async function handleInstallPOS() {
    if (installPromptEvent) {
      await installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice.catch(() => null);
      setInstallPromptEvent(null);

      if (choice?.outcome === 'accepted') {
        setToast({ message: 'TPV instalado en este ordenador', type: 'success' });
        return;
      }
    }

    downloadPOSShortcut();
  }

  async function openLocalCashClosing(mode: CashClosingMode) {
    const storage = getOfflineStorage();
    const [cache, orders] = await Promise.all([storage.getPOSCashClosing(tenantId, mode), storage.getOrders()]);
    const { stats, preview } = buildOfflineCashClosing({ tenantId, mode, cache, orders,
      timeZone: restaurantTimeZone, operatingHours: restaurantOperatingHours, country });
    if (closingTenantRef.current !== tenantId) return;
    setCashClosingStats(stats);
    setOfflineClosingPreview(preview);
    setCashClosingMode(mode);
    setShowCashClosing(true);
  }

  async function handleOpenCashClosing() {
    if (closingLoading) return;
    setClosingLoading(true);
    try {
      const loggedStaff = getLoggedStaffFromBrowser(tenantId);
      if (loggedStaff.staffId && !selectedStaffId) setSelectedStaffId(loggedStaff.staffId);
      if (loggedStaff.staffName && !selectedStaffName) setSelectedStaffName(loggedStaff.staffName);
      if (!isOnline || !navigator.onLine) {
        await openLocalCashClosing('current');
        return;
      }
      const stats = await fetchCurrentCashClosingStats(tenantId);
      if (closingTenantRef.current !== tenantId) return;
      setCashClosingStats(stats);
      setOfflineClosingPreview(null);
      setCashClosingMode('current');
      setShowCashClosing(true);
    } catch (error) {
      console.error('Error calculating closing stats:', error);
      try { await openLocalCashClosing('current'); }
      catch { setToast({ message: 'No se pudo leer el corte guardado en este TPV. Conserva las ventas y vuelve a intentar.', type: 'error' }); }
    } finally {
      setClosingLoading(false);
    }
  }

  async function handleOpenPendingCashClosing() {
    setClosingLoading(true);
    try {
      const loggedStaff = getLoggedStaffFromBrowser(tenantId);
      if (loggedStaff.staffId && !selectedStaffId) setSelectedStaffId(loggedStaff.staffId);
      if (loggedStaff.staffName && !selectedStaffName) setSelectedStaffName(loggedStaff.staffName);
      if (!isOnline || !navigator.onLine) { await openLocalCashClosing('pending'); return; }
      const stats = await fetchPendingCashClosingStats(tenantId);

      if (closingTenantRef.current !== tenantId) return;

      if (!stats) {
        setToast({ message: 'No hay cierres pendientes anteriores', type: 'success' });
        setPendingCashClosingStats(null);
        return;
      }

      setCashClosingStats(stats);
      setOfflineClosingPreview(null);
      setCashClosingMode('pending');
      setShowCashClosing(true);
    } catch (error) {
      console.error('Error opening pending closing stats:', error);
      try { await openLocalCashClosing('pending'); }
      catch (localError) { setToast({ message: localError instanceof Error ? localError.message : 'No hay un corte pendiente guardado en este TPV.', type: 'error' }); }
    } finally {
      setClosingLoading(false);
    }
  }

  function openCashBillPaymentModal() {
    setBillPaymentMethod('cash');
    setShowBillPayment(true);
  }

  function openExternalBillPaymentModal() {
    setBillPaymentMethod('external');
    setShowBillPayment(true);
  }

  function closeBillPaymentModal() {
    setShowBillPayment(false);
    setBillPaymentMethod('cash');
  }

  async function handleSaveBillPayment(data: {
    supplierName: string;
    concept: string;
    invoiceNumber: string;
    amount: number;
    notes: string;
  }) {
    try {
      const loggedStaff = getLoggedStaffFromBrowser(tenantId);
      const cashierStaffId = selectedStaffId || loggedStaff.staffId;
      const cashierStaffName = selectedStaffName || loggedStaff.staffName || 'Sin asignar';
      const billMethod = billPaymentMethod;

      await saveBillPaymentViaApi({
        tenantId,
        staffId: cashierStaffId,
        staffName: cashierStaffName,
        paymentMethod: billMethod,
        ...data,
      });

      closeBillPaymentModal();

      if (billMethod === 'external') {
        setToast({ message: 'Factura pagada por aparte registrada', type: 'success' });
        return;
      }

      setToast({ message: 'Factura pagada y salida registrada en caja', type: 'success' });
      await refreshOpenCashClosingStats();
      await refreshPendingCashClosing();

      try {
        await openCashDrawer(tenantId);
      } catch (drawerError) {
        console.warn('No se pudo abrir el cajon despues de pagar factura:', drawerError);
      }
    } catch (error) {
      console.error('Error saving bill payment:', error);
      setToast({
        message: error instanceof Error ? error.message : 'Error al registrar el pago de factura',
        type: 'error',
      });
    }
  }

  async function handleSaveCashClosing(actualCash: number, notes: string) {
    if (!cashClosingStats) return;
    if (!isOnline || !navigator.onLine || offlineClosingPreview || await countPendingPOSOrders(tenantId) > 0) {
      throw new Error('Conecta el TPV y sincroniza las ventas locales antes de guardar el cierre definitivo.');
    }

    try {
      const loggedStaff = getLoggedStaffFromBrowser(tenantId);
      const closingStaffId = selectedStaffId || loggedStaff.staffId;
      const closingStaffName = selectedStaffName || loggedStaff.staffName || 'Sin asignar';
      // The POST recalculates the cut under tenant authorization and returns
      // its authoritative stats. A preceding GET duplicated those same reads.
      const mode = cashClosingMode || 'current';
      const requestId = getClosingRequestId(localStorage, tenantId, mode);
      const { closing, stats: savedStats, replayed } = await saveCashClosingViaApi({
        requestId,
        tenantId,
        mode,
        staffId: closingStaffId,
        staffName: closingStaffName,
        actualCashCount: actualCash,
        notes,
      });
      confirmClosingRequest(localStorage, tenantId, mode, requestId);

      setCashClosingStats(savedStats);

      await getOfflineStorage().clearPOSCashClosing(tenantId).catch(() => console.warn('No se pudo limpiar la consulta local del corte guardado'));
      void fetchCurrentCashClosingStats(tenantId).catch(() => {});

      setToast({ message: replayed ? '✓ Cierre ya guardado: se recuperó la confirmación original' : '✓ Caja cerrada exitosamente', type: 'success' });
      if (cashClosingMode === 'pending') {
        setPendingCashClosingStats(null);
      }
      setShowCashClosing(false);
      setCashClosingStats(null);
      setCashClosingMode(null);
      await refreshPendingCashClosing(true);

      void (async () => {
        try {
          const { data: settings, error } = await supabase
            .from('restaurant_settings')
            .select('default_receipt_printer_id, display_name, phone')
            .eq('tenant_id', tenantId)
            .maybeSingle();

          if (error) throw new Error(error.message);
          if (!settings?.default_receipt_printer_id) {
            setToast({ message: 'Cierre guardado. No hay impresora de recibos configurada.', type: 'error' });
            return;
          }

          const expectedCash = Math.max(0, savedStats.cashSales - (Number(savedStats.billPaymentsTotal) || 0));

          await printCashClosingReceipt(tenantId, settings.default_receipt_printer_id, {
            closingId: closing?.id,
            restaurantName: settings.display_name || restaurantName,
            restaurantPhone: settings.phone || restaurantPhone,
            staffName: closingStaffName,
            closedAt: closing?.closed_at || new Date().toISOString(),
            periodStart: savedStats.periodStart,
            periodEnd: savedStats.periodEnd,
            cashSales: savedStats.cashSales,
            cardSales: savedStats.cardSales,
            otherSales: savedStats.otherSales,
            totalSales: savedStats.totalSales,
            billPaymentsTotal: savedStats.billPaymentsTotal,
            billPaymentsCount: savedStats.billPaymentsCount,
            billPayments: savedStats.billPayments,
            totalDeliveryFees: savedStats.totalDeliveryFees,
            deliveryOrderCount: savedStats.deliveryOrderCount,
            totalTax: savedStats.totalTax,
            totalDiscount: savedStats.totalDiscount,
            expectedCash,
            actualCash,
            difference: expectedCash - actualCash,
            transactionCount: savedStats.transactionCount,
            ordersCompleted: savedStats.ordersCompleted,
            ordersCancelled: savedStats.ordersCancelled,
            notes,
            currencyInfo,
          });
          setToast({ message: 'Cierre guardado e impreso', type: 'success' });
        } catch (printError) {
          setToast({
            message: `Cierre guardado. No se pudo imprimir: ${printError instanceof Error ? printError.message : String(printError)}`,
            type: 'error',
          });
        }
      })();

      // Optionally clear cart after successful closing
      setTimeout(() => {
        setCart([]);
        setDiscount(0);
        setDiscountCode('');
      }, 1000);
    } catch (error) {
      console.error('Error saving cash closing:', error);
      setToast({ message: 'Error al guardar el cierre de caja', type: 'error' });
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Error('No se recibió confirmación del cierre. Revisa Cierres de caja antes de volver a guardarlo.');
      }
      throw error;
    }
  }

  async function handleOrderSelected(order: any) {
    setCartRecoveryRequired(false);
    try {
      const isPaidReceipt = order.payment_status === 'paid';
      const normalizedPaymentMethod = normalizePOSPaymentMethod(order.payment_method);
      // Convert order items to cart items
      const cartItems = (order.items || []).map((item: any, index: number) => ({
        menu_item_id: item.menu_item_id || item.item_id || item.id || `order-item-${order.id}-${index}`,
        name: item.name,
        price: Number(item.price || 0),
        quantity: Number(item.qty ?? item.quantity ?? 1),
        notes: item.notes || undefined,
        is_manual: item.is_manual === true || !(item.menu_item_id || item.item_id || item.id),
      }));

      setCart(cartItems);
      setLoadedOrderId(order.id);
      setLoadedOrderContext({
        id: order.id,
        orderNumber: order.order_number || null,
        paymentStatus: order.payment_status || null,
        status: order.status || null,
        deliveryFee: Number(order.delivery_fee || 0),
        deliveryZoneId: order.delivery_zone_id || null,
        deliveryZoneName: order.delivery_zone_name || null,
        originalTotal: Number(order.total || 0),
        paymentMethod: normalizedPaymentMethod,
        deliveryType: order.delivery_type || null,
        tableNumber: order.table_number ?? null,
      });
      setPosOrderType(order.delivery_type === 'delivery' ? 'delivery' : 'takeaway');
      const matchingDeliveryZone = deliveryOptions.find(
        (zone) => Math.abs(Number(zone.fee || 0) - Number(order.delivery_fee || 0)) < 0.01
      );
      setSelectedDeliveryZoneId(order.delivery_type === 'delivery' ? matchingDeliveryZone?.id || null : null);
      setPaymentMethod(normalizedPaymentMethod);
      setPosMode('simple');
      setDiscount(0);
      setDiscountCode('');
      setTip(0);

      // Hide Find & Pay and Incoming panels; the built-in right cart panel stays visible.
      setShowFindPayPanel(false);
      setShowIncomingPanel(false);

      setToast({
        message: isPaidReceipt
          ? `Recibo ${order.order_number} cargado para editar`
          : `Pedido ${order.order_number} cargado - Procede al pago`,
        type: 'success'
      });
    } catch (error) {
      console.error('Error loading order:', error);
      setToast({ message: 'Error al cargar el pedido', type: 'error' });
    }
  }

  function requestTouchText(options: TouchTextRequest) {
    if (touchTextResolverRef.current) {
      touchTextResolverRef.current(null);
    }

    setTouchTextValue(options.value);
    setTouchTextRequest(options);

    return new Promise<string | null>((resolve) => {
      touchTextResolverRef.current = resolve;
    });
  }

  function confirmTouchText() {
    touchTextResolverRef.current?.(touchTextValue);
    touchTextResolverRef.current = null;
    setTouchTextRequest(null);
    setTouchTextValue('');
  }

  function cancelTouchText() {
    touchTextResolverRef.current?.(null);
    touchTextResolverRef.current = null;
    setTouchTextRequest(null);
    setTouchTextValue('');
  }

  async function cancelIncomingOrder(orderId: string, orderNumber?: string) {
    const label = orderNumber || 'este ticket';
    const confirmed = window.confirm(
      `Anular ${label}?\n\nEl ticket quedara registrado como anulado para auditoria, pero saldra de pendientes y no contara como venta cobrada.`
    );
    if (!confirmed) return;

    try {
      setCancellingOrderId(orderId);
      const response = await fetch(`/api/orders/${orderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId,
          status: 'cancelled',
          cancel_reason: selectedStaffName ? `Anulado desde TPV por ${selectedStaffName}` : 'Anulado desde TPV',
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || 'No se pudo anular el ticket');
      }

      setIncomingOrders((orders) => orders.filter((order) => order.id !== orderId));
      if (loadedOrderId === orderId) {
        setLoadedOrderId(null);
        setLoadedOrderContext(null);
        setCart([]);
        setDiscount(0);
        setDiscountCode('');
        setTip(0);
      }
      await fetchIncomingOrders();
      setToast({ message: `${label} anulado y guardado en historial`, type: 'success' });
    } catch (error) {
      console.error('Error cancelling incoming order:', error);
      setToast({
        message: error instanceof Error ? error.message : 'Error al anular el ticket',
        type: 'error',
      });
    } finally {
      setCancellingOrderId(null);
    }
  }

  async function voidCompletedSale(order: any): Promise<boolean> {
    const label = order.order_number || 'esta venta';
    const reason = await requestTouchText({
      title: `Motivo para anular ${label}`,
      value: '',
      maxLength: 140,
      multiline: true,
    });

    if (reason === null) return false;
    if (!reason.trim()) {
      setToast({ message: 'Debes escribir un motivo para anular la venta', type: 'error' });
      return false;
    }

    const confirmed = window.confirm(
      `Anular ${label}?\n\nLa venta quedara registrada como anulada y no contara en el cierre de caja.`
    );
    if (!confirmed) return false;

    const response = await fetch(`/api/orders/${order.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        tenantId,
        status: 'cancelled',
        cancel_reason: selectedStaffName
          ? `Venta anulada desde TPV por ${selectedStaffName}: ${reason.trim()}`
          : `Venta anulada desde TPV: ${reason.trim()}`,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || 'No se pudo anular la venta');
    }

    if (loadedOrderId === order.id) {
      setLoadedOrderId(null);
      setLoadedOrderContext(null);
      setCart([]);
      setDiscount(0);
      setDiscountCode('');
      setTip(0);
    }
    await fetchIncomingOrders();
    setToast({ message: `${label} anulado. No contara en el cierre de caja.`, type: 'success' });
    return true;
  }

  async function removeReceiptItem(order: any, itemIndex: number) {
    const items = Array.isArray(order.items) ? order.items : [];
    const item = items[itemIndex];
    if (!item) return null;

    const confirmed = window.confirm(`Quitar "${item.name}" del recibo ${order.order_number || ''}?`);
    if (!confirmed) return null;

    const updatedItems = items.filter((_: any, index: number) => index !== itemIndex);
    const newSubtotal = updatedItems.reduce(
      (sum: number, current: any) => sum + Number(current.price || 0) * Number(current.qty ?? current.quantity ?? 1),
      0
    );
    const newTax = Number(order.tax || 0) > 0 && Number(order.subtotal || 0) > 0
      ? Math.round((newSubtotal * (Number(order.tax || 0) / Number(order.subtotal || 1))) * 100) / 100
      : 0;
    const newDeliveryFee = Number(order.delivery_fee || 0);
    const newTotal = Math.max(0, newSubtotal + (taxIncluded ? 0 : newTax) + newDeliveryFee);

    const response = await fetch(`/api/orders/${order.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        tenantId,
        items: updatedItems,
        subtotal: newSubtotal,
        tax: newTax,
        delivery_fee: newDeliveryFee,
        total: newTotal,
        edit_reason: selectedStaffName
          ? `Producto quitado desde TPV por ${selectedStaffName}: ${item.name}`
          : `Producto quitado desde TPV: ${item.name}`,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || 'No se pudo modificar el recibo');
    }

    const updatedOrder = data.order || {
      ...order,
      items: updatedItems,
      subtotal: newSubtotal,
      tax: newTax,
      delivery_fee: newDeliveryFee,
      total: newTotal,
    };

    if (loadedOrderId === order.id) {
      setCart(updatedItems.map((current: any, index: number) => ({
        menu_item_id: current.menu_item_id || current.item_id || current.id || `order-item-${order.id}-${index}`,
        name: current.name,
        price: Number(current.price || 0),
        quantity: Number(current.qty ?? current.quantity ?? 1),
        notes: current.notes || undefined,
        is_manual: current.is_manual === true || !(current.menu_item_id || (current as any).item_id || (current as any).id),
      })));
    }

    await fetchIncomingOrders();
    setToast({ message: 'Producto quitado del recibo. Puedes reimprimirlo.', type: 'success' });
    return updatedOrder;
  }

  async function restoreLinkedTableCart(saved: CartData, restoreVersion: number) {
    const ids = [...new Set(saved.billingOrderIds || [])];
    setCart(saved.items);
    setBillingOrderIds(ids);
    setSelectedTableNumber(saved.selectedTableNumber);
    setPosMode('table');
    setCartRecoveryRequired(true);
    if (!ids.length) return;
    try {
      const { data, error } = await supabase.from('orders')
        .select('id, order_number, table_number, waiter_name, notes, total, payment_status, status, created_at, items')
        .eq('tenant_id', tenantId).in('id', ids).retry(false).abortSignal(AbortSignal.timeout(8000));
      if (cartRestoreVersionRef.current !== restoreVersion) return;
      if (error || !data || data.length !== ids.length) throw new Error('No se pudo verificar la cuenta de mesa. Reintenta con conexión.');
      const pending = (data as DineInOrder[]).filter(order => order.payment_status === 'pending' && order.status !== 'cancelled');
      if (pending.length === 0) {
        resetCurrentCartForNextCustomer();
        setToast({ message: 'Esta cuenta ya está cobrada o anulada. No se vuelve a cargar.', type: 'success' });
        return;
      }
      setDineInOrders(current => [...pending, ...current.filter(order => !ids.includes(order.id))]);
      loadTableToCart(pending);
      setToast({ message: 'Cuenta de mesa recuperada y verificada', type: 'success' });
    } catch (error) {
      if (cartRestoreVersionRef.current === restoreVersion) setToast({ message: error instanceof Error ? error.message : 'Revisa la conexión para recuperar la mesa', type: 'error' });
    }
  }

  async function restoreCart() {
    const restoreVersion = cartRestoreVersionRef.current;
    try {
      const savedState = decodePOSCartState(localStorage.getItem(`pos-cart-state-${tenantId}`));
      const legacyCart = localStorage.getItem(`pos-cart-${tenantId}`);
      const explicitlyCleared = Boolean(localStorage.getItem(`pos-cart-cleared-${tenantId}`));
      if (savedState?.items.length) {
        if (savedState.billingOrderIds?.length || savedState.posMode === 'table') {
          await restoreLinkedTableCart(savedState, restoreVersion);
        } else {
          setCart(savedState.items);
          setDiscount(savedState.discount || 0);
          setDiscountCode(savedState.discountCode || '');
          setPaymentMethod(normalizePOSPaymentMethod(savedState.paymentMethod));
          setTip(savedState.tip || 0);
          // A saved receipt must be selected again rather than become a new sale.
          setCartRecoveryRequired(Boolean(savedState.loadedOrderId));
        }
        return;
      }
      if (legacyCart) {
        try {
          const items = JSON.parse(legacyCart);
          if (Array.isArray(items) && items.length) {
            setCart(items);
            // Old versions saved products without account identity. Never guess
            // that these are a new sale or automatically send them to a table.
            setCartRecoveryRequired(true);
            return;
          }
        } catch { /* Preserve malformed legacy data for manual recovery. */ }
      }
      if (explicitlyCleared) return;
      const remote = await loadCartFromSupabase(tenantId, cartClient);
      if (!remote || cartRestoreVersionRef.current !== restoreVersion) return;
      if (remote.billingOrderIds?.length || remote.posMode === 'table') {
        await restoreLinkedTableCart(remote, restoreVersion);
        return;
      }
      setCart(remote.items);
      setDiscount(remote.discount);
      setDiscountCode(remote.discountCode);
      setPaymentMethod(normalizePOSPaymentMethod(remote.paymentMethod));
      setCartRecoveryRequired(Boolean(remote.loadedOrderId) || remote.billingOrderIds === undefined);
    } finally {
      cartRestoredRef.current = true;
    }
  }

  // Save cart to localStorage AND Supabase whenever it changes
  useEffect(() => {
    if (cartRemoteSyncTimerRef.current) {
      window.clearTimeout(cartRemoteSyncTimerRef.current);
      cartRemoteSyncTimerRef.current = null;
    }

    const syncVersion = ++cartRemoteSyncVersionRef.current;

    if (cartRecoveryRequired) return;

    if (!cartRestoredRef.current) {
      if (cart.length > 0) {
        cartRestoreVersionRef.current += 1;
      }
      previousCartLengthRef.current = cart.length;
      return;
    }

    if (typeof window !== 'undefined') {
      // Save to localStorage (quick)
      if (cart.length > 0) {
        localStorage.setItem(`pos-cart-state-${tenantId}`, encodePOSCartState({
          items: cart, discount, discountCode, paymentMethod, posMode, selectedStaffId,
          selectedStaffName, selectedTableId, selectedTableNumber, tip, taxRate,
          billingOrderIds, loadedOrderId: loadedOrderId || undefined,
        }));
        localStorage.setItem(`pos-cart-${tenantId}`, JSON.stringify(cart));
        localStorage.setItem(`pos-discount-${tenantId}`, discount.toString());
        localStorage.setItem(`pos-discount-code-${tenantId}`, discountCode);
        localStorage.removeItem(`pos-cart-cleared-${tenantId}`);
      } else {
        localStorage.removeItem(`pos-cart-state-${tenantId}`);
        localStorage.removeItem(`pos-cart-${tenantId}`);
        localStorage.removeItem(`pos-discount-${tenantId}`);
        localStorage.removeItem(`pos-discount-code-${tenantId}`);
        if (previousCartLengthRef.current > 0) {
          localStorage.setItem(`pos-cart-cleared-${tenantId}`, String(Date.now()));
        }
      }
    }

    const shouldAbandonRemoteCart = cart.length === 0 && previousCartLengthRef.current > 0;

    if (tenantId && isOnline && (cart.length > 0 || shouldAbandonRemoteCart)) {
      const cartData = {
        items: cart,
        billingOrderIds,
        loadedOrderId: loadedOrderId || undefined,
        discount,
        discountCode,
        paymentMethod,
        posMode,
        selectedStaffId,
        selectedStaffName,
        selectedTableId,
        selectedTableNumber,
        tip,
        taxRate,
        taxIncluded,
      };

      cartRemoteSyncTimerRef.current = window.setTimeout(() => {
        cartRemoteSyncTimerRef.current = null;
        if (cartRemoteSyncVersionRef.current !== syncVersion) return;

        if (cartData.items.length > 0) {
          void enqueueCartRemoteSync(() => {
            // The queue may have waited behind a stalled write. Only the
            // latest snapshot can still be sent when it reaches the front.
            if (cartRemoteSyncVersionRef.current !== syncVersion) return Promise.resolve();
            return saveCartToSupabase(tenantId, cartData, cartClient);
          }).catch((err) => {
            console.error('Background cart sync failed (will use localStorage):', err);
          });
        } else {
          void enqueueCartRemoteSync(() => abandonCurrentCartSession(tenantId, cartClient)).catch((err) => {
            console.error('Background cart cleanup failed:', err);
          });
        }
      }, POS_CART_REMOTE_SYNC_DEBOUNCE_MS);
    }
    previousCartLengthRef.current = cart.length;

    return () => {
      if (cartRemoteSyncTimerRef.current) {
        window.clearTimeout(cartRemoteSyncTimerRef.current);
        cartRemoteSyncTimerRef.current = null;
      }
    };
  }, [
    cart,
    billingOrderIds,
    loadedOrderId,
    cartRecoveryRequired,
    discount,
    discountCode,
    enqueueCartRemoteSync,
    isOnline,
    paymentMethod,
    posMode,
    selectedStaffId,
    selectedStaffName,
    selectedTableId,
    selectedTableNumber,
    cartClient,
    tenantId,
    tip,
    taxRate,
    taxIncluded,
  ]);

  useEffect(() => {
    dineInPanelVisibleRef.current = showDineInPanel;
  }, [showDineInPanel]);

  // Real-time subscription for incoming orders (delivery/pickup)
  useEffect(() => {
    if (!tenantId || !isOnline) return;

    const subscription = supabase
      .channel(`incoming-orders:${tenantId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'orders',
          filter: `tenant_id=eq.${tenantId}`,
        },
        async (payload) => {
          const newOrder = payload.new as any;
          if (newOrder.delivery_type === 'delivery' || newOrder.delivery_type === 'pickup') {
            const isNewOrder = !knownOrderIds.current.has(newOrder.id);
            if (isNewOrder) {
              playNewOrderSound();
              knownOrderIds.current.add(newOrder.id);
              await fetchIncomingOrders();
            }
          } else if (newOrder.delivery_type === 'dine-in' && isPosCreatedDineInOrder(newOrder)) {
            const shouldMuteDineInOrder = isMutedLocalDineInOrder(newOrder);
            knownDineInOrderIds.current.add(newOrder.id);
            await fetchDineInOrders({ notify: false });
            if (shouldMuteDineInOrder) return;

            playNewOrderSound();
            const items: any[] = newOrder.items || [];
            setOrderNotification({
              tableNumber: newOrder.table_number ?? null,
              waiter: newOrder.waiter_name ?? null,
              items: items.map((i: any) => `${i.qty ?? i.quantity ?? 1}× ${i.name}`),
            });
            if (notificationTimerRef.current) clearTimeout(notificationTimerRef.current);
            notificationTimerRef.current = setTimeout(() => setOrderNotification(null), 6000);
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'orders',
          filter: `tenant_id=eq.${tenantId}`,
        },
        async (payload) => {
          const updated = payload.new as any;
          if (updated.delivery_type === 'delivery' || updated.delivery_type === 'pickup') {
            await fetchIncomingOrders();
          } else if (updated.delivery_type === 'dine-in' && isPosCreatedDineInOrder(updated)) {
            await fetchDineInOrders({ notify: false });
          }
        }
      )
      .subscribe();

    // Initial fetch
    fetchIncomingOrders();
    void fetchDineInOrders({ notify: false });

    let nextBackgroundRefreshAt = 0;
    const refreshOrdersWhenVisible = (includeTables: boolean) => {
      if (document.visibilityState !== 'visible') return;
      // Browsers commonly emit both focus and visibilitychange together.
      if (Date.now() < nextBackgroundRefreshAt) return;
      nextBackgroundRefreshAt = Date.now() + 5_000;
      fetchIncomingOrders();
      if (includeTables) fetchDineInOrders({ notify: true });
    };
    const deferred = createDeferredVisibleRefresh(() => refreshOrdersWhenVisible(true), 350);
    const refreshWhenVisible = deferred.schedule;
    const polling = window.setInterval(() => {
      const state = latestTableSyncStateRef.current;
      refreshOrdersWhenVisible(dineInPanelVisibleRef.current || state.selectedTableNumber !== null || state.billingOrderIds.length > 0);
    }, POS_ORDERS_REFRESH_FALLBACK_MS);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);

    return () => {
      deferred.cancel();
      window.clearInterval(polling);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
      subscription.unsubscribe();
    };
  }, [isOnline, playNewOrderSound, tenantId]);

  async function fetchIncomingOrders() {
    if (!isOnline || document.visibilityState !== 'visible' || incomingOrdersFetchInFlightRef.current) return;

    try {
      incomingOrdersFetchInFlightRef.current = true;
      const { data, error } = await supabase
        .from('orders')
        .select('id, order_number, customer_name, customer_phone, delivery_type, delivery_address, total, status, payment_status, items, created_at')
        .eq('tenant_id', tenantId)
        .or(`delivery_type.eq.delivery,delivery_type.eq.pickup`)
        .not('status', 'in', '("delivered","cancelled")')
        .or('payment_status.is.null,payment_status.neq.paid')
        .order('created_at', { ascending: false })
        .limit(20)
        .retry(false)
        .abortSignal(AbortSignal.timeout(8_000));

      if (!error && data) {
        const mapped = data.map((o: any) => ({
          ...o,
          items: Array.isArray(o.items) ? o.items : [],
        }));
        setIncomingOrders(mapped);
        mapped.forEach((order: IncomingOrder) => knownOrderIds.current.add(order.id));
      }
    } catch (error) {
      console.error('Error fetching incoming orders:', error);
    } finally {
      incomingOrdersFetchInFlightRef.current = false;
    }
  }

  async function fetchAllTables() {
    const { data } = await supabase
      .from('tables')
      .select('id, table_number, seats, location')
      .eq('tenant_id', tenantId)
      .order('table_number', { ascending: true });
    if (data) setAllTables(data as RestaurantTable[]);
  }

  function isMutedLocalDineInOrder(order: { id?: string | null; table_number?: number | null; source?: string | null; notes?: string | null; waiter_name?: string | null }) {
    if (order.id && mutedDineInOrderIdsRef.current.has(order.id)) return true;
    if (isPosCreatedDineInOrder(order)) return true;

    const tableNumber = Number(order.table_number || 0);
    if (!tableNumber) return false;

    const muteUntil = mutedDineInTablesUntilRef.current.get(tableNumber) || 0;
    if (muteUntil > Date.now()) return true;
    if (muteUntil) mutedDineInTablesUntilRef.current.delete(tableNumber);
    return false;
  }

  function rememberLocallyClosedDineInOrders(orderIds: string[]) {
    const uniqueOrderIds = [...new Set(orderIds.filter(Boolean))];
    if (uniqueOrderIds.length === 0) return;

    const expiresAt = Date.now() + POS_DINE_IN_LOCAL_CLOSE_SUPPRESS_MS;
    uniqueOrderIds.forEach((orderId) => locallyClosedDineInOrderIdsRef.current.set(orderId, expiresAt));
    const closedOrderIds = new Set(uniqueOrderIds);
    setDineInOrders((current) => current.filter((order) => !closedOrderIds.has(order.id)));
  }

  function filterLocallyClosedDineInOrders(orders: DineInOrder[]) {
    const now = Date.now();
    const closedOrderIds = locallyClosedDineInOrderIdsRef.current;
    closedOrderIds.forEach((expiresAt, orderId) => {
      if (expiresAt <= now) closedOrderIds.delete(orderId);
    });

    if (closedOrderIds.size === 0) return orders;
    return orders.filter((order) => !closedOrderIds.has(order.id));
  }

  async function fetchDineInOrders(options: { notify?: boolean } = {}) {
    if (!isOnline || document.visibilityState !== 'visible') return;
    if (dineInOrdersFetchInFlightRef.current || tableCartSyncInFlightRef.current || sendToTableInFlightRef.current || paymentInFlightRef.current) {
      dineInRefreshRequestedRef.current = true;
      return;
    }
    const readVersion = dineInMutationVersionRef.current;
    dineInRefreshRequestedRef.current = false;

    try {
      dineInOrdersFetchInFlightRef.current = true;
      const { data, error } = await supabase
        .from('orders')
        .select('id, order_number, table_number, waiter_name, notes, total, payment_status, status, created_at, items')
        .eq('tenant_id', tenantId)
        .eq('delivery_type', 'dine-in')
        .eq('payment_status', 'pending')
        .neq('status', 'cancelled')
        .eq('waiter_name', DEFAULT_POS_WAITER_NAME)
        .order('created_at', { ascending: false })
        .limit(60)
        .retry(false)
        .abortSignal(AbortSignal.timeout(8_000));

      if (readVersion !== dineInMutationVersionRef.current) {
        dineInRefreshRequestedRef.current = true;
        return;
      }
      if (!error && data) {
        const mapped = filterLocallyClosedDineInOrders(
          (data as DineInOrder[]).filter((order) =>
            (order.items || []).some((item) => getOrderItemQty(item) > 0)
          )
        );
        const tableSyncState = latestTableSyncStateRef.current;
        const activeBillingOrderIds = new Set(tableSyncState.billingOrderIds);
        const activeTableNumber = tableSyncState.selectedTableNumber;
        const preserveActiveTable =
          activeBillingOrderIds.size > 0 &&
          activeTableNumber !== null &&
          (tableCartSyncInFlightRef.current || Boolean(pendingTableCartSyncRef.current));
        const newOrders = mapped.filter((order) => !knownDineInOrderIds.current.has(order.id));
        const notifyOrders = newOrders.filter((order) => !isMutedLocalDineInOrder(order));

        setDineInOrders((current) => {
          if (!preserveActiveTable) return mapped;

          const optimisticOrderId = activeTableNumber !== null
            ? optimisticTableOrderIdsRef.current.get(activeTableNumber)
            : undefined;
          const preservedActiveOrders = current.filter((order) =>
            activeBillingOrderIds.has(order.id) || (optimisticOrderId ? order.id === optimisticOrderId : false)
          );
          const mappedOutsideActiveTable = mapped.filter((order) =>
            !activeBillingOrderIds.has(order.id) && order.table_number !== activeTableNumber
          );

          return [...preservedActiveOrders, ...mappedOutsideActiveTable];
        });
        mapped.forEach((order) => knownDineInOrderIds.current.add(order.id));

        if (options.notify && firstDineInFetchDone.current && notifyOrders.length > 0) {
          const latest = notifyOrders[0];
          playNewOrderSound();
          setOrderNotification({
            tableNumber: latest.table_number ?? null,
            waiter: latest.waiter_name ?? null,
            items: (latest.items || []).map((item: any) => `${item.qty ?? item.quantity ?? 1}× ${item.name}`),
          });
          if (notificationTimerRef.current) clearTimeout(notificationTimerRef.current);
          notificationTimerRef.current = setTimeout(() => setOrderNotification(null), 6000);
        }

        firstDineInFetchDone.current = true;
      }
    } catch (error) {
      console.error('Error fetching dine-in orders:', error);
    } finally {
      dineInOrdersFetchInFlightRef.current = false;
      if (dineInRefreshRequestedRef.current && !tableCartSyncInFlightRef.current && !sendToTableInFlightRef.current && !paymentInFlightRef.current) {
        dineInRefreshRequestedRef.current = false;
        queueMicrotask(() => { void fetchDineInOrders({ notify: false }); });
      }
    }
  }

  async function printDineInKitchenTicket(tableOrders: DineInOrder[]) {
    if (!tableOrders.length) return;

    try {
      const { data: settings, error } = await supabase
        .from('restaurant_settings')
        .select('default_receipt_printer_id, kitchen_printer_id, display_name')
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (error) throw new Error(error.message);

      const printerId = settings?.kitchen_printer_id || settings?.default_receipt_printer_id;
      if (!printerId) {
        setToast({ message: 'No hay impresora de cocina o recibos configurada', type: 'error' });
        return;
      }

      const firstOrder = tableOrders[0];
      const items = tableOrders.flatMap((order) =>
        (order.items || []).map((item, index) => ({
          menu_item_id: item.item_id || `${order.id}-${index}`,
          name: item.name,
          quantity: getOrderItemQty(item),
          notes: (item as any).notes || null,
        }))
      );

      await printKitchenTicket(tenantId, printerId, {
        orderId: firstOrder.id,
        orderNumber: firstOrder.table_number ? `Mesa ${firstOrder.table_number}` : firstOrder.order_number || 'Comanda salon',
        restaurantName: settings?.display_name || restaurantName,
        ticketType: 'kitchen',
        items,
        deliveryType: 'dine-in',
        tableNumber: firstOrder.table_number || undefined,
        waiterName: firstOrder.waiter_name || undefined,
        timestamp: new Date().toISOString(),
      });

      setToast({ message: 'Comanda enviada a cocina', type: 'success' });
    } catch (error) {
      setToast({
        message: `No se pudo imprimir cocina: ${error instanceof Error ? error.message : String(error)}`,
        type: 'error',
      });
    }
  }

  async function voidOrderItem(orderId: string, itemIndex: number) {
    const order = dineInOrders.find(o => o.id === orderId);
    if (!order) return;

    const item = order.items[itemIndex];
    const confirmed = window.confirm(
      item
        ? `Anular "${item.name}" de Mesa ${order.table_number || ''}?`
        : 'Anular este item?'
    );
    if (!confirmed) return;

    const updatedItems = order.items.filter((_, i) => i !== itemIndex);
    const newTotal = getOrderItemsTotal(updatedItems);
    const isEmptyOrder = updatedItems.length === 0;
    const previousDineInOrders = dineInOrders;
    const previousBillingOrderIds = [...billingOrderIds];
    const previousCart = cloneCartItems(cart);
    const previousLoadedTableBaseCart = loadedTableBaseCart ? cloneCartItems(loadedTableBaseCart) : null;
    const nextOrder = {
      ...order,
      items: updatedItems,
      total: newTotal,
      status: isEmptyOrder ? 'cancelled' : order.status,
    } as DineInOrder;

    try {
      setDineInOrders((current) =>
        current
          .map((currentOrder) => (currentOrder.id === orderId ? nextOrder : currentOrder))
          .filter((currentOrder) => currentOrder.id !== orderId || !isEmptyOrder)
      );
      if (billingOrderIds.includes(orderId)) {
        const nextBillingOrderIds = isEmptyOrder
          ? billingOrderIds.filter((id) => id !== orderId)
          : billingOrderIds;
        const nextBillingOrders = nextBillingOrderIds
          .map((id) => (id === orderId ? nextOrder : dineInOrders.find((currentOrder) => currentOrder.id === id)))
          .filter((currentOrder): currentOrder is DineInOrder => Boolean(currentOrder));
        const nextCart = mergeOrdersToCart(nextBillingOrders);
        setBillingOrderIds(nextBillingOrderIds);
        setCart(nextCart);
        setLoadedTableBaseCart(cloneCartItems(nextCart));
      }

      const response = await fetch(`/api/orders/${orderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId,
          items: updatedItems,
          subtotal: newTotal,
          tax: 0,
          delivery_fee: 0,
          total: newTotal,
          status: isEmptyOrder ? 'cancelled' : undefined,
          cancel_reason: isEmptyOrder
            ? selectedStaffName
              ? `Comanda vacia anulada desde TPV por ${selectedStaffName}`
              : 'Comanda vacia anulada desde TPV'
            : undefined,
          edit_reason: selectedStaffName
            ? `Item anulado desde TPV por ${selectedStaffName}: ${item?.name || 'item'}`
            : `Item anulado desde TPV: ${item?.name || 'item'}`,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'No se pudo anular el item');
      if (isEmptyOrder) rememberLocallyClosedDineInOrders([orderId]);

      setToast({
        message: isEmptyOrder ? 'Comanda vacia anulada' : 'Item anulado',
        type: 'success'
      });
      void fetchDineInOrders();
    } catch (error) {
      setDineInOrders(previousDineInOrders);
      setBillingOrderIds(previousBillingOrderIds);
      setCart(previousCart);
      setLoadedTableBaseCart(previousLoadedTableBaseCart);
      setToast({
        message: error instanceof Error ? error.message : 'No se pudo anular el item',
        type: 'error',
      });
    }
  }
    /*

    const orderUpdate: Record<string, any> = {
      items: updatedItems,
      subtotal: newTotal,
      tax: 0,
      total: newTotal,
    };
    if (isEmptyOrder) {
      orderUpdate.status = 'cancelled';
      orderUpdate.cancel_reason = selectedStaffName
        ? `Comanda vacia anulada desde TPV por ${selectedStaffName}`
        : 'Comanda vacia anulada desde TPV';
    }

    await supabase
      .from('orders')
      .update(orderUpdate)
      .eq('id', orderId);

    await fetchDineInOrders();
    setToast({
      message: isEmptyOrder ? 'Comanda vacia anulada' : 'Ítem anulado',
      type: 'success'
    });
  }

    */
  function loadTableToCart(tableOrders: DineInOrder[], options?: { afterSplitPayment?: boolean }) {
    if (!tableOrders.length) return;
    if (tableCartSaving || sendToTableInFlightRef.current || tableCartSyncInFlightRef.current || pendingTableCartSyncRef.current ||
        (paymentInFlightRef.current && !options?.afterSplitPayment)) {
      setToast({ message: 'Espera a que termine de guardarse o cobrarse la cuenta.', type: 'error' });
      return;
    }
    setCartRecoveryRequired(false);
    const savedTableOrders = uniqueDineInOrders(tableOrders);
    const mergedItems = mergeOrdersToCart(savedTableOrders);
    invalidatePendingCartSync();
    clearDraftCartForTableSwitch();
    setLoadedOrderId(null);
    setLoadedOrderContext(null);
    setLoadedOrderIds([]);
    setSelectedDeliveryZoneId(null);
    setRegisterInPreviousPeriod(false);
    setPosOrderType('takeaway');
    setCart(mergedItems);
    setLoadedTableBaseCart(cloneCartItems(mergedItems));
    setSplitBillMode(false);
    setSplitSelections({});
    setPosMode('table');
    setSelectedTableId(null);
    const first = savedTableOrders[0];
    setSelectedTableNumber(first.table_number);
    setSelectedStaffId(null);
    setSelectedStaffName(first.waiter_name || '');
    setBillingOrderIds(savedTableOrders.map(o => o.id));
    setExpandedTable(null);
    setShowDineInPanel(false);
    setShowIncomingPanel(false);
    setShowFindPayPanel(false);
  }

  function reviewPreviousTableOrder(order: DineInOrder) {
    if (processingPayment || tableCartSaving || sendingToTable) return;
    if (cart.length > 0 && !billingOrderIds.includes(order.id)) {
      setToast({ message: 'Primero guarda o descarga la cuenta del carrito para revisar otra cuenta.', type: 'error' });
      return;
    }
    loadTableToCart([order]);
  }

  function formatTableAccountDate(order: DineInOrder) {
    const date = new Date(order.created_at);
    return Number.isFinite(date.getTime())
      ? date.toLocaleString(currencyInfo.locale, { timeZone: restaurantTimeZone, dateStyle: 'short', timeStyle: 'short' })
      : 'Fecha por revisar';
  }

  function handleAndroidTapToPayTable() {
    if (!androidTapToPayAvailable || !window.EccofoodAndroidTapToPay) return;
    if (billingOrderIds.length === 0 || !selectedTableNumber) {
      setToast({ message: 'Carga una mesa completa antes de cobrar con Tap to Pay', type: 'error' });
      return;
    }

    setProcessingPayment(true);
    window.EccofoodAndroidTapToPay.payTable(JSON.stringify({
      tenantId,
      tenantSlug: tenantSlug || null,
      orderIds: billingOrderIds,
      tableNumber: selectedTableNumber,
      amount: paymentBaseTotal + tip,
      currency: currencyInfo.code,
    }));
  }

  function updateSplitSelection(itemId: string, nextQty: number) {
    const item = cart.find((cartItem) => getPOSCartLineKey(cartItem) === itemId);
    if (!item) return;

    const clampedQty = Math.max(0, Math.min(item.quantity, nextQty));
    setSplitSelections((current) => {
      const next = { ...current };
      if (clampedQty <= 0) {
        delete next[itemId];
      } else {
        next[itemId] = clampedQty;
      }
      return next;
    });
  }

  function toggleSplitBillMode() {
    if (billingOrderIds.length === 0) {
      setToast({ message: 'Carga una mesa para dividir el pago', type: 'error' });
      return;
    }

    setSplitBillMode((current) => {
      const next = !current;
      if (!next) setSplitSelections({});
      return next;
    });
  }


  function applyPOSBootstrapData(data: any) {
    const loadedCategories: Category[] = data.categories || [];
    setCategories(loadedCategories);
    setSelectedCategory((current) =>
      current && loadedCategories.some((category) => category.id === current)
        ? current
        : loadedCategories[0]?.id ?? null
    );
    const remoteMenu: MenuItem[] = data.menu || [];
    remoteMenu.forEach(item => newlyCreatedProductsRef.current.delete(item.id));
    const currentMenu = [...newlyCreatedProductsRef.current.values(), ...remoteMenu];
    setMenu(currentMenu);
    setAllTables(data.tables || []);

    if (data.tenant) {
      if (data.tenant.organization_name) setRestaurantName(data.tenant.organization_name);
      if (data.tenant.logo_url) setRestaurantLogo(data.tenant.logo_url);
    }
    if (data.settings) {
      setRestaurantTimeZone(getRestaurantTimeZone({ timezone: data.settings.timezone, settingsCountry: data.settings.country, tenantCountry: country }));
      setRestaurantOperatingHours(data.settings.operating_hours || null);
      setTaxRate(Number(data.settings.tax_rate || 0));
      setDeliveryEnabled(data.settings.delivery_enabled === true);
      setDeliveryFee(Number(data.settings.delivery_fee || 0));
      setDeliveryZones(
        Array.isArray(data.settings.delivery_zones)
          ? data.settings.delivery_zones
              .map((zone: any) => ({
                id: String(zone.id || zone.name || zone.fee),
                name: String(zone.name || 'Zona delivery'),
                fee: Number(zone.fee || 0),
                min_order: Number(zone.min_order || 0),
              }))
              .filter((zone: DeliveryZone) => zone.id && zone.fee >= 0)
          : []
      );
      if (data.settings.display_name) setRestaurantName(data.settings.display_name);
      if (data.settings.phone) setRestaurantPhone(data.settings.phone);
    }
    return currentMenu;
  }

  function handleProductCreated(item: CreatedPOSProduct, warning?: string) {
    newlyCreatedProductsRef.current.set(item.id, item);
    setMenu(current => [item, ...current.filter(product => product.id !== item.id)]);
    setSelectedCategory(item.category_id);
    setSearchQuery('');
    setShowNewProduct(false);
    setToast({ message: warning || `Producto guardado: ${item.name}`, type: warning ? 'error' : 'success' });
    void (async () => {
      try {
        const cached = await getOfflineStorage().getPOSBootstrap(tenantId);
        if (cached) await getOfflineStorage().cachePOSBootstrap(tenantId, {
          ...cached, menu: [item, ...(cached.menu || []).filter((product: MenuItem) => product.id !== item.id)],
        });
      } catch { console.warn('POS product saved; local cache update pending'); }
    })();
    void fetchMenuData();
  }

  async function fetchMenuData() {
    if (menuDataFetchInFlightRef.current) return;

    try {
      menuDataFetchInFlightRef.current = true;
      const response = await fetchPOSBootstrapWithTimeout(tenantId);

      if (!response) {
        throw new Error('El TPV tardo mucho en cargar datos');
      }

      if (!response.ok) throw new Error(`POS bootstrap failed: ${response.status}`);

      const data = await response.json();
      const currentMenu = applyPOSBootstrapData(data);
      lastBootstrapFailureAtRef.current = 0;
      lastBootstrapSuccessAtRef.current = Date.now();
      setIsOnline(true);
      await getOfflineStorage().cachePOSBootstrap(tenantId, {
        categories: data.categories || [],
        menu: currentMenu,
        tables: data.tables || [],
        tenant: data.tenant || null,
        settings: data.settings || null,
        branding: data.branding || null,
      });
    } catch (error) {
      lastBootstrapFailureAtRef.current = Date.now();
      setIsOnline(false);
      console.warn('POS bootstrap fallback:', error instanceof Error ? error.message : error);
      const cachedBootstrap = await getOfflineStorage().getPOSBootstrap(tenantId);
      if (cachedBootstrap) {
        applyPOSBootstrapData(cachedBootstrap);
        if (!offlineBootstrapToastShownRef.current) {
          offlineBootstrapToastShownRef.current = true;
          setToast({
            message: 'TPV abierto en modo local con los ultimos datos guardados',
            type: 'success',
          });
        }
      } else {
        if (!offlineBootstrapToastShownRef.current) {
          offlineBootstrapToastShownRef.current = true;
          setToast({
            message: 'No hay datos locales del TPV. Abre una vez con internet para instalar el modo offline.',
            type: 'error',
          });
        }
      }
    } finally {
      menuDataFetchInFlightRef.current = false;
      setLoading(false);
    }
  }

  function addToCart(item: MenuItem) {
    if (item.available === false) {
      setToast({ message: `${item.name} esta marcado como no disponible`, type: 'error' });
      return;
    }

    const itemKey = getOrderItemKey({ menu_item_id: item.id, name: item.name, price: item.price });
    const existing = cart.find((c) => getOrderItemKey(c) === itemKey);
    const nextCart = existing
      ? cart.map((c) => (c === existing ? { ...c, quantity: c.quantity + 1 } : c))
      : [
          ...cart,
          {
            menu_item_id: item.id,
            name: item.name,
            price: item.price,
            quantity: 1,
          },
        ];

    updateCartAndLoadedTable(nextCart, '');
  }

  function addManualItemToCart(name: string, price: number) {
    if (!Number.isFinite(price) || price <= 0) {
      setToast({ message: 'El valor manual debe ser mayor que cero', type: 'error' });
      return;
    }

    const manualId = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    updateCartAndLoadedTable(
      [
        ...cart,
        {
          menu_item_id: manualId,
          name,
          price,
          quantity: 1,
          notes: 'Cobro manual',
          is_manual: true,
        },
      ],
      ''
    );
  }

  function addManualItem() {
    setManualItemName(MANUAL_CHARGE_NAME);
    setShowManualItemPriceKeyboard(true);
  }

  async function syncLoadedTableCart(nextCart: CartItem[], successMessage: string, persistedState?: typeof latestTableSyncStateRef.current) {
    if (paymentInFlightRef.current) return;
    const tableSyncVersion = tableCartSyncVersionRef.current;
    const tableSyncState = persistedState || latestTableSyncStateRef.current;
    let queuedSyncSource = tableSyncState;
    const activeBillingOrderIds = [...tableSyncState.billingOrderIds];
    const activeDineInOrders = tableSyncState.dineInOrders;
    const activeSelectedTableNumber = tableSyncState.selectedTableNumber;

    if (splitBillMode || (activeBillingOrderIds.length === 0 && !activeSelectedTableNumber)) {
      setCart(nextCart);
      return;
    }

    if (tableCartSyncInFlightRef.current) {
      setTableCartSaving(true);
      setCart(nextCart);
      applyOptimisticTableCart(nextCart, activeSelectedTableNumber, activeBillingOrderIds);
      latestTableSyncStateRef.current = {
        ...latestTableSyncStateRef.current,
        cart: cloneCartItems(nextCart),
      };
      pendingTableCartSyncRef.current = {
        nextCart: cloneCartItems(nextCart),
        successMessage,
        version: tableSyncVersion,
      };
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setToast({ message: 'Para modificar una mesa abierta necesitas internet', type: 'error' });
      return;
    }

    const previousCart = cloneCartItems(tableSyncState.cart);
    const previousDineInOrders = activeDineInOrders;
    const previousBillingOrderIds = [...activeBillingOrderIds];
    const previousLoadedTableBaseCart = tableSyncState.loadedTableBaseCart ? cloneCartItems(tableSyncState.loadedTableBaseCart) : null;
    const desiredQuantities = getPOSItemQuantities(nextCart);

    let nextTableOrders: DineInOrder[] = [];
    const nextBillingOrderIds: string[] = [];

    for (const orderId of activeBillingOrderIds) {
      const tableOrder = activeDineInOrders.find((order) => order.id === orderId);
      if (!tableOrder) continue;

      const nextItems = ((tableOrder.items || [])
        .map((item) => {
          const key = getOrderItemKey(item);
          const qty = getOrderItemQty(item);
          const keepQty = Math.min(qty, Math.max(0, desiredQuantities.get(key) || 0));
          desiredQuantities.set(key, Math.max(0, (desiredQuantities.get(key) || 0) - keepQty));
          return keepQty > 0 ? { ...item, qty: keepQty, quantity: keepQty } : null;
        })
        .filter(Boolean)) as DineInOrder['items'];

      const nextSubtotal = getOrderItemsTotal(nextItems);
      const nextTax = calculateTaxAmount(nextSubtotal, taxRate, taxIncluded);
      const nextTotal = nextSubtotal + (taxIncluded ? 0 : nextTax);
      const isEmptyOrder = nextItems.length === 0;

      const nextOrder = {
        ...tableOrder,
        items: nextItems,
        total: nextTotal,
        status: isEmptyOrder ? 'cancelled' : tableOrder.status,
      } as DineInOrder;

      if (!isEmptyOrder) {
        nextTableOrders.push(nextOrder);
        nextBillingOrderIds.push(orderId);
      }
    }

    const extraItems = takePOSItemQuantities(nextCart, desiredQuantities);

    if (extraItems.length > 0 && activeBillingOrderIds.length > 0) {
      const primaryOrderId = nextBillingOrderIds[0] || activeBillingOrderIds[0];
      const primaryOrder =
        nextTableOrders.find((order) => order.id === primaryOrderId) ||
        activeDineInOrders.find((order) => order.id === primaryOrderId);

      if (primaryOrder) {
        const keptItems = nextTableOrders.find((order) => order.id === primaryOrderId)?.items || [];
        const mergedItems = mergeExtraItemsIntoOrderItems(keptItems, extraItems);
        const mergedSubtotal = getOrderItemsTotal(mergedItems);
        const mergedTax = calculateTaxAmount(mergedSubtotal, taxRate, taxIncluded);
        const mergedTotal = mergedSubtotal + (taxIncluded ? 0 : mergedTax);
        const mergedOrder = {
          ...primaryOrder,
          items: mergedItems,
          total: mergedTotal,
          status: primaryOrder.status === 'cancelled' ? 'pending' : primaryOrder.status,
        } as DineInOrder;

        nextTableOrders = [
          mergedOrder,
          ...nextTableOrders.filter((order) => order.id !== primaryOrder.id),
        ];
        if (!nextBillingOrderIds.includes(primaryOrder.id)) {
          nextBillingOrderIds.unshift(primaryOrder.id);
        }
        extraItems.length = 0;
      }
    }

    const nextBaseCart = mergeOrdersToCart(nextTableOrders);

    try {
      tableCartSyncInFlightRef.current = true;
      dineInMutationVersionRef.current += 1;
      setTableCartSaving(true);
      setCart(nextCart);
      applyOptimisticTableCart(nextCart, activeSelectedTableNumber, activeBillingOrderIds);
      setDineInOrders((current) =>
        current
          .map((order) => {
            const updated = [...nextTableOrders, ...activeBillingOrderIds
              .filter((orderId) => !nextBillingOrderIds.includes(orderId))
              .map((orderId) => ({ id: orderId, status: 'cancelled' } as DineInOrder))]
              .find((item) => item.id === order.id);
            return updated ? { ...order, ...updated } : order;
          })
          .filter((order) => !activeBillingOrderIds.includes(order.id) || nextBillingOrderIds.includes(order.id))
      );
      setBillingOrderIds(nextBillingOrderIds);
      setLoadedTableBaseCart(nextBaseCart);
      setIncomingOrders((orders) => orders.filter((order) => !activeBillingOrderIds.includes(order.id)));

      const csrfToken = await getFreshCSRFToken();
      for (const orderId of activeBillingOrderIds) {
        if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

        const updatedOrder = nextTableOrders.find((order) => order.id === orderId);
        const originalOrder = activeDineInOrders.find((order) => order.id === orderId);
        if (!originalOrder) continue;

        const nextItems = updatedOrder?.items || [];
        const nextSubtotal = getOrderItemsTotal(nextItems);
        const nextTax = calculateTaxAmount(nextSubtotal, taxRate, taxIncluded);
        const nextTotal = nextSubtotal + (taxIncluded ? 0 : nextTax);
        const isEmptyOrder = nextItems.length === 0;

        const response = await fetch(`/api/orders/${orderId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
          credentials: 'include',
          body: JSON.stringify({
            tenantId,
            items: nextItems,
            subtotal: nextSubtotal,
            tax: nextTax,
            delivery_fee: 0,
            total: nextTotal,
            status: isEmptyOrder ? 'cancelled' : originalOrder.status,
            cancel_reason: isEmptyOrder ? `Mesa ${activeSelectedTableNumber}: productos quitados desde TPV` : undefined,
            edit_reason: `Mesa ${activeSelectedTableNumber}: cuenta actualizada desde carrito TPV`,
            table_cart_edit: true,
          }),
        });

        if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(errorData.error || 'No se pudo guardar la mesa');
        }
      }

      rememberLocallyClosedDineInOrders(
        activeBillingOrderIds.filter((orderId) => !nextBillingOrderIds.includes(orderId))
      );

      if (extraItems.length > 0) {
        if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

        if (!activeSelectedTableNumber) {
          throw new Error('Selecciona la mesa para agregar productos');
        }

        const tableNumber = activeSelectedTableNumber;
        const extraSubtotal = extraItems.reduce(
          (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0),
          0
        );
        const optimisticOrderId = `optimistic-table-extra-${Date.now()}`;
        const formattedItems = extraItems.map((item) => ({
          menu_item_id: item.is_manual ? null : item.menu_item_id,
          is_manual: item.is_manual === true,
          name: item.name,
          price: item.price,
          qty: item.quantity,
          notes: item.notes || null,
        }));
        const optimisticOrder: DineInOrder = {
          id: optimisticOrderId,
          order_number: `Mesa ${tableNumber}`,
          table_number: tableNumber,
          waiter_name: DEFAULT_POS_WAITER_NAME,
          notes: 'Comanda enviada desde TPV',
          total: extraSubtotal,
          payment_status: 'pending',
          status: 'pending',
          created_at: new Date().toISOString(),
          items: formattedItems,
        };

        mutedDineInOrderIdsRef.current.add(optimisticOrderId);
        mutedDineInTablesUntilRef.current.set(tableNumber, Date.now() + POS_DINE_IN_MUTE_MS);
        knownDineInOrderIds.current.add(optimisticOrderId);
        const liveOptimisticOrderId = optimisticTableOrderIdsRef.current.get(tableNumber);
        setDineInOrders((current) => [
          optimisticOrder,
          ...current.filter((order) => order.id !== liveOptimisticOrderId),
        ]);

        const response = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
          credentials: 'include',
          body: JSON.stringify({
            tenantId,
            tenantSlug: tenantSlug || null,
            customerInfo: {
              name: `Mesa ${tableNumber}`,
              email: null,
              phone: null,
            },
            items: formattedItems,
            deliveryType: 'dine-in',
            deliveryAddress: null,
            waiterName: DEFAULT_POS_WAITER_NAME,
            tableNumber,
            notes: 'Comanda enviada desde TPV',
            source: 'pos',
          }),
        });

        if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

        if (!response.ok) {
          mutedDineInOrderIdsRef.current.delete(optimisticOrderId);
          const errorData = await response.json().catch(() => ({}));
          throw new Error(errorData.error || 'No se pudo agregar productos a la mesa');
        }

        const savedOrder = await response.json().catch(() => null);
        if (savedOrder?.orderId) {
          if (liveOptimisticOrderId) {
            optimisticTableOrderIdsRef.current.delete(tableNumber);
            mutedDineInOrderIdsRef.current.delete(liveOptimisticOrderId);
          }
          mutedDineInOrderIdsRef.current.delete(optimisticOrderId);
          mutedDineInOrderIdsRef.current.add(savedOrder.orderId);
          mutedDineInTablesUntilRef.current.set(tableNumber, Date.now() + POS_DINE_IN_MUTE_MS);
          knownDineInOrderIds.current.add(savedOrder.orderId);
          setDineInOrders((current) => reconcileSavedDineInOrder(
            current,
            [optimisticOrderId, liveOptimisticOrderId],
            savedOrder.orderId,
            savedOrder.orderNumber,
          ));
          if (!nextBillingOrderIds.includes(savedOrder.orderId)) {
            nextBillingOrderIds.push(savedOrder.orderId);
          }
        }
      }

      if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

      // A fast final X can remove an order from optimistic UI state while the
      // previous PATCH is still running. The next write must use this confirmed
      // account baseline, not the now-empty display, or it will skip the PATCH.
      queuedSyncSource = {
        cart: cloneCartItems(nextCart),
        dineInOrders: [...nextTableOrders, ...activeDineInOrders.filter(order => !activeBillingOrderIds.includes(order.id))],
        billingOrderIds: [...nextBillingOrderIds],
        loadedTableBaseCart: cloneCartItems(nextCart),
        selectedTableNumber: activeSelectedTableNumber,
      };
      rememberLocallyClosedDineInOrders(activeBillingOrderIds.filter(id => !nextBillingOrderIds.includes(id)));
      if (successMessage) {
        setToast({ message: successMessage, type: 'success' });
      }
      if (nextBillingOrderIds.length === 0 && nextCart.length === 0) {
        setCart([]);
        setLoadedTableBaseCart(null);
        setSelectedTableId(null);
        setSelectedTableNumber(null);
        setSelectedStaffId(null);
        setSelectedStaffName('');
        setBillingOrderIds([]);
        setPosMode('simple');
      } else {
        setBillingOrderIds(nextBillingOrderIds);
        setLoadedTableBaseCart(cloneCartItems(nextCart));
      }
      void fetchDineInOrders();
      void fetchIncomingOrders();
    } catch (error) {
      if (tableCartSyncVersionRef.current !== tableSyncVersion) return;

      setCart(previousCart);
      setDineInOrders(previousDineInOrders);
      setBillingOrderIds(previousBillingOrderIds);
      setLoadedTableBaseCart(previousLoadedTableBaseCart);
      setToast({
        message: error instanceof Error ? error.message : 'No se pudo guardar la mesa',
        type: 'error',
      });
    } finally {
      tableCartSyncInFlightRef.current = false;
      dineInMutationVersionRef.current += 1;
      const pendingSync = pendingTableCartSyncRef.current;
      if (pendingSync && pendingSync.version === tableCartSyncVersionRef.current) {
        pendingTableCartSyncRef.current = null;
        window.setTimeout(() => {
          if (tableCartSyncVersionRef.current !== pendingSync.version) return;
          void syncLoadedTableCart(pendingSync.nextCart, pendingSync.successMessage, queuedSyncSource);
        }, 0);
      } else {
        pendingTableCartSyncRef.current = null;
        setTableCartSaving(false);
        void fetchDineInOrders({ notify: false });
      }
    }
  }

  function updateCartAndLoadedTable(nextCart: CartItem[], successMessage: string) {
    if (cartRecoveryRequired) {
      setToast({ message: 'Primero verifica si el carrito recuperado corresponde a una mesa.', type: 'error' });
      return;
    }
    const shouldSyncSelectedTable =
      posMode === 'table' &&
      Boolean(selectedTableNumber) &&
      billingOrderIds.length > 0 &&
      !splitBillMode &&
      !loadedOrderId;

    if (shouldSyncSelectedTable || billingOrderIds.length > 0) {
      void syncLoadedTableCart(nextCart, successMessage);
      return;
    }
    setCart(nextCart);
  }

  function removeFromCart(itemId: string) {
    const nextCart = cart.filter((c) => getPOSCartLineKey(c) !== itemId);
    updateCartAndLoadedTable(nextCart, '');
  }

  function updateNotes(itemId: string, notes: string) {
    setCart((prev) =>
      prev.map((c) => (getPOSCartLineKey(c) === itemId ? { ...c, notes } : c))
    );
  }

  function updateQuantity(itemId: string, quantity: number) {
    if (quantity <= 0) {
      removeFromCart(itemId);
    } else {
      const nextCart = cart.map((c) => (getPOSCartLineKey(c) === itemId ? { ...c, quantity } : c));
      updateCartAndLoadedTable(nextCart, '');
    }
  }

  async function renameManualCartItem(item: CartItem) {
    if (!item.is_manual) return;

    const name = await requestTouchText({
      title: 'Nombre del producto',
      value: item.name === MANUAL_CHARGE_NAME ? '' : item.name,
      maxLength: 60,
    });
    if (name === null) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setToast({ message: 'Escribe el nombre del producto manual', type: 'error' });
      return;
    }

    const nextCart = cart.map((current) =>
      getPOSCartLineKey(current) === getPOSCartLineKey(item) ? { ...current, name: trimmedName } : current
    );
    updateCartAndLoadedTable(nextCart, '');
  }

  function removeDeliveryFromLoadedReceipt() {
    setLoadedOrderContext((current) =>
      current
        ? {
            ...current,
            deliveryFee: 0,
            deliveryZoneId: null,
            deliveryZoneName: null,
            deliveryType: current.tableNumber ? current.deliveryType : 'takeaway',
          }
        : current
    );
    setSelectedDeliveryZoneId(null);
    setToast({ message: 'Domicilio quitado del recibo. Guarda los cambios para aplicar.', type: 'success' });
  }

  function applyDeliveryZoneToLoadedReceipt(zone: DeliveryZone | null) {
    setSelectedDeliveryZoneId(zone?.id || null);
    setLoadedOrderContext((current) =>
      current
        ? {
            ...current,
            deliveryFee: zone ? Number(zone.fee || 0) : 0,
            deliveryZoneId: zone?.id || null,
            deliveryZoneName: zone?.name || null,
            deliveryType: zone ? 'delivery' : (current.tableNumber ? current.deliveryType : 'takeaway'),
          }
        : current
    );
    setToast({
      message: zone
        ? `Domicilio ${formatPriceWithCurrency(zone.fee, currencyInfo.code, currencyInfo.locale)} agregado al recibo. Guarda los cambios para aplicar.`
        : 'Domicilio quitado del recibo. Guarda los cambios para aplicar.',
      type: 'success',
    });
  }

  function resetCurrentCartForNextCustomer() {
    setCartRecoveryRequired(false);
    invalidatePendingCartSync();
    invalidatePendingTableCartSync();
    setCart([]);
    setDiscount(0);
    setDiscountCode('');
    setTip(0);
    setPendingPaymentData(null);
    setLoadedOrderId(null);
    setLoadedOrderContext(null);
    setLoadedOrderIds([]);
    setBillingOrderIds([]);
    setPaymentMethod('cash');
    setSelectedCategory(categories[0]?.id ?? null);
    setSearchQuery('');
    setSelectedTableId(null);
    setSelectedTableNumber(null);
    setSelectedStaffId(null);
    setSelectedStaffName('');
    setSelectedDeliveryZoneId(null);
    setRegisterInPreviousPeriod(false);
    setPosMode('simple');
    setPosOrderType('takeaway');
    setShowIncomingPanel(false);
    setShowDineInPanel(false);
    setShowFindPayPanel(false);
    setSplitBillMode(false);
    setSplitSelections({});
    setLoadedTableBaseCart(null);

    if (typeof window !== 'undefined') {
      localStorage.removeItem(`pos-cart-${tenantId}`);
      localStorage.removeItem(`pos-discount-${tenantId}`);
      localStorage.removeItem(`pos-discount-code-${tenantId}`);
    }

    setPaymentResetKey((value) => value + 1);
  }

  function clearDraftCartForTableSwitch() {
    invalidatePendingTableCartSync();
    setCart([]);
    setDiscount(0);
    setDiscountCode('');
    setTip(0);
    setPendingPaymentData(null);
    setPaymentMethod('cash');
    setSplitBillMode(false);
    setSplitSelections({});
    setLoadedTableBaseCart(null);

    if (typeof window !== 'undefined') {
      localStorage.removeItem(`pos-cart-${tenantId}`);
      localStorage.removeItem(`pos-discount-${tenantId}`);
      localStorage.removeItem(`pos-discount-code-${tenantId}`);
    }

    setPaymentResetKey((value) => value + 1);
  }

  function cloneCartItems(items: CartItem[]) {
    return items.map((item) => ({ ...item }));
  }

  function formatCartItemsForOrder(items: CartItem[]) {
    return items.map((item) => ({
      menu_item_id: item.is_manual ? null : item.menu_item_id,
      item_id: item.is_manual ? null : item.menu_item_id,
      is_manual: item.is_manual === true,
      name: item.name,
      price: item.price,
      qty: item.quantity,
      quantity: item.quantity,
      notes: item.notes || null,
    }));
  }

  function mergeExtraItemsIntoOrderItems(
    orderItems: DineInOrder['items'],
    extraItems: CartItem[]
  ): DineInOrder['items'] {
    const merged = [...(orderItems || [])];

    formatCartItemsForOrder(extraItems).forEach((extraItem) => {
      const extraKey = getOrderItemKey(extraItem);
      const existingIndex = merged.findIndex((item) => getOrderItemKey(item) === extraKey);
      if (existingIndex >= 0) {
        const current = merged[existingIndex];
        const quantity = getOrderItemQty(current) + getOrderItemQty(extraItem);
        merged[existingIndex] = { ...current, qty: quantity, quantity };
      } else {
        merged.push(extraItem);
      }
    });

    return merged;
  }

  function applyOptimisticTableCart(
    nextCart: CartItem[],
    tableNumber: number | null,
    activeBillingOrderIds = billingOrderIds,
  ) {
    if (!tableNumber || splitBillMode) return;

    const optimisticOrderId =
      optimisticTableOrderIdsRef.current.get(tableNumber) || `optimistic-table-live-${tableNumber}-${Date.now()}`;
    optimisticTableOrderIdsRef.current.set(tableNumber, optimisticOrderId);

    setDineInOrders((current) => {
      const desiredQuantities = getPOSItemQuantities(nextCart);

      const nextOrders = current
        .filter((order) => order.id !== optimisticOrderId)
        .map((order) => {
          if (!activeBillingOrderIds.includes(order.id)) return order;

          const nextItems = ((order.items || [])
            .map((item) => {
              const key = getOrderItemKey(item);
              const qty = getOrderItemQty(item);
              const keepQty = Math.min(qty, Math.max(0, desiredQuantities.get(key) || 0));
              desiredQuantities.set(key, Math.max(0, (desiredQuantities.get(key) || 0) - keepQty));
              return keepQty > 0 ? { ...item, qty: keepQty, quantity: keepQty } : null;
            })
            .filter(Boolean)) as DineInOrder['items'];

          return {
            ...order,
            items: nextItems,
            total: getOrderItemsTotal(nextItems),
            status: nextItems.length === 0 ? 'cancelled' : order.status,
          };
        })
        .filter((order) => !activeBillingOrderIds.includes(order.id) || (order.items || []).some((item) => getOrderItemQty(item) > 0));

      const extraItems = takePOSItemQuantities(nextCart, desiredQuantities);

      if (extraItems.length === 0) return nextOrders;

      const primaryOrderIndex = nextOrders.findIndex((order) => activeBillingOrderIds.includes(order.id));
      const existingTableOrder = current.find((order) => activeBillingOrderIds.includes(order.id));

      if (primaryOrderIndex >= 0) {
        const primaryOrder = nextOrders[primaryOrderIndex];
        const mergedItems = mergeExtraItemsIntoOrderItems(primaryOrder.items || [], extraItems);
        nextOrders[primaryOrderIndex] = {
          ...primaryOrder,
          items: mergedItems,
          total: getOrderItemsTotal(mergedItems),
          status: primaryOrder.status === 'cancelled' ? 'pending' : primaryOrder.status,
        };
        return nextOrders;
      }

      const subtotal = extraItems.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
      const optimisticOrder: DineInOrder = {
        id: optimisticOrderId,
        order_number: existingTableOrder?.order_number || `Mesa ${tableNumber}`,
        table_number: tableNumber,
        waiter_name: existingTableOrder?.waiter_name || DEFAULT_POS_WAITER_NAME,
        notes: 'Comanda enviada desde TPV',
        source: 'pos',
        total: subtotal,
        payment_status: 'pending',
        status: 'pending',
        created_at: existingTableOrder?.created_at || new Date().toISOString(),
        items: formatCartItemsForOrder(extraItems),
      };

      mutedDineInOrderIdsRef.current.add(optimisticOrderId);
      mutedDineInTablesUntilRef.current.set(tableNumber, Date.now() + POS_DINE_IN_MUTE_MS);
      knownDineInOrderIds.current.add(optimisticOrderId);

      return [optimisticOrder, ...nextOrders];
    });
  }

  function getLoadedTableAdditions() {
    if (!loadedTableBaseCart || billingOrderIds.length === 0) return [];

    const baseQuantities = getPOSItemQuantities(loadedTableBaseCart);

    return cart
      .map((item) => {
        const key = getOrderItemKey(item);
        const baseQty = baseQuantities.get(key) || 0;
        baseQuantities.set(key, Math.max(0, baseQty - Number(item.quantity || 0)));
        const extraQty = Number(item.quantity || 0) - baseQty;
        return extraQty > 0 ? { ...item, quantity: extraQty } : null;
      })
      .filter((item): item is CartItem => Boolean(item));
  }

  function getCurrentAccountLabel() {
    if (selectedTableNumber) return `Mesa ${selectedTableNumber}`;
    if (posOrderType === 'delivery') return 'Domicilio';
    if (posOrderType === 'pickup') return 'Para recoger';
    return 'Mostrador';
  }

  function handleHoldCurrentAccount() {
    if (cartRecoveryRequired) {
      setToast({ message: 'Identifica primero si el carrito recuperado pertenece a una mesa.', type: 'error' });
      return;
    }
    if (cart.length === 0) {
      setToast({ message: 'Agrega productos antes de guardar la cuenta', type: 'error' });
      return;
    }

    if (loadedOrderId || billingOrderIds.length > 0) {
      setToast({ message: 'Termina o cancela el ticket cargado antes de guardar otra cuenta', type: 'error' });
      return;
    }

    const heldAccount: HeldPOSAccount = {
      id: `held-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label: getCurrentAccountLabel(),
      createdAt: new Date().toISOString(),
      items: cart.map((item) => ({ ...item })),
      total,
      discount,
      discountCode,
      tip,
      paymentMethod,
      posMode,
      posOrderType,
      selectedTableId,
      selectedTableNumber,
      selectedStaffId,
      selectedStaffName,
      selectedDeliveryZoneId,
    };

    persistHeldAccounts([heldAccount, ...heldAccounts].slice(0, 20));
    resetCurrentCartForNextCustomer();
    setShowHeldAccountsPanel(false);
    setToast({ message: 'Cuenta guardada en espera', type: 'success' });
  }

  function handleSavedAccountButton() {
    if (cart.length > 0) {
      handleHoldCurrentAccount();
      return;
    }

    if (heldAccounts.length === 0) {
      setToast({ message: 'No hay cuentas guardadas para recuperar', type: 'error' });
      return;
    }

    if (heldAccounts.length === 1) {
      handleResumeHeldAccount(heldAccounts[0].id);
      return;
    }

    setShowHeldAccountsPanel(true);
  }

  function handleResumeHeldAccount(accountId: string) {
    if (cart.length > 0 || loadedOrderId || billingOrderIds.length > 0) {
      setToast({ message: 'Guarda o cobra la cuenta actual antes de recuperar otra', type: 'error' });
      return;
    }

    const account = heldAccounts.find((item) => item.id === accountId);
    if (!account) {
      setToast({ message: 'No se encontro la cuenta guardada', type: 'error' });
      return;
    }

    const loggedStaff = getLoggedStaffFromBrowser(tenantId);
    const nextOrderType =
      account.posOrderType === 'delivery' || account.posOrderType === 'pickup'
        ? account.posOrderType
        : 'takeaway';

    setCart(account.items.map((item) => ({ ...item })));
    setDiscount(Number(account.discount || 0));
    setDiscountCode(account.discountCode || '');
    setTip(Number(account.tip || 0));
    setPaymentMethod(normalizePOSPaymentMethod(account.paymentMethod));
    setPosMode(account.posMode === 'table' ? 'table' : 'simple');
    setPosOrderType(nextOrderType);
    setSelectedTableId(account.selectedTableId || null);
    setSelectedTableNumber(account.selectedTableNumber || null);
    setSelectedStaffId(account.selectedStaffId || loggedStaff.staffId || null);
    setSelectedStaffName(account.selectedStaffName || loggedStaff.staffName || '');
    setSelectedDeliveryZoneId(account.selectedDeliveryZoneId || null);
    setPendingPaymentData(null);
    setLoadedOrderId(null);
    setLoadedOrderContext(null);
    setLoadedOrderIds([]);
    setBillingOrderIds([]);
    setLoadedTableBaseCart(null);
    setShowIncomingPanel(false);
    setShowDineInPanel(false);
    setShowFindPayPanel(false);

    if (typeof window !== 'undefined') {
      localStorage.setItem(`pos-cart-${tenantId}`, JSON.stringify(account.items));
      localStorage.setItem(`pos-discount-${tenantId}`, String(account.discount || 0));
      localStorage.setItem(`pos-discount-code-${tenantId}`, account.discountCode || '');
    }

    persistHeldAccounts(heldAccounts.filter((item) => item.id !== accountId));
    setPaymentResetKey((value) => value + 1);
    setShowHeldAccountsPanel(false);
    setToast({ message: 'Cuenta recuperada', type: 'success' });
  }

  function handleDeleteHeldAccount(accountId: string) {
    persistHeldAccounts(heldAccounts.filter((item) => item.id !== accountId));
    setToast({ message: 'Cuenta en espera eliminada', type: 'success' });
  }

  function selectTableForCurrentCart(tableId: string, tableNumber: number) {
    const switchingTables = selectedTableNumber !== null && selectedTableNumber !== tableNumber;

    if (switchingTables || billingOrderIds.length > 0 || loadedOrderId) {
      clearDraftCartForTableSwitch();
    }

    setSelectedTableId(tableId);
    setSelectedTableNumber(tableNumber);
    setSelectedStaffId(null);
    setSelectedStaffName('');
    setPosMode('table');
    setBillingOrderIds([]);
    setLoadedTableBaseCart(null);
    setLoadedOrderId(null);
    setLoadedOrderContext(null);
    setLoadedOrderIds([]);
    setShowDineInPanel(false);
    setShowIncomingPanel(false);
    setShowFindPayPanel(false);
    latestTableSyncStateRef.current = {
      ...latestTableSyncStateRef.current,
      cart: switchingTables || billingOrderIds.length > 0 || loadedOrderId ? [] : latestTableSyncStateRef.current.cart,
      billingOrderIds: [],
      loadedTableBaseCart: null,
      selectedTableNumber: tableNumber,
    };
  }

  function handleTableShortcutClick(tableId: string, tableNumber: number, tableOrders?: DineInOrder[]) {
    if (cartRecoveryRequired && billingOrderIds.length === 0) {
      if (tableOrders?.length) loadTableToCart(tableOrders);
      else setToast({ message: 'No hay una cuenta pendiente en esta mesa. Revisa el carrito recuperado.', type: 'error' });
      return;
    }
    if (sendToTableInFlightRef.current || tableCartSyncInFlightRef.current || pendingTableCartSyncRef.current || paymentInFlightRef.current) {
      setToast({ message: 'Espera a que termine de guardarse o cobrarse la cuenta.', type: 'error' });
      return;
    }
    const additions = getLoadedTableAdditions();
    const isSameSelectedTable = selectedTableNumber === tableNumber;

    if (billingOrderIds.length > 0 && additions.length > 0 && isSameSelectedTable) {
      if (loadedPreviousTableOrder) {
        void syncLoadedTableCart(cart, 'Cuenta anterior actualizada');
        return;
      }
      void handleSendCartToTable({ tableNumber, items: additions });
      return;
    }

    if (billingOrderIds.length > 0 && additions.length > 0) {
      setToast({ message: `Primero agrega los productos nuevos a Mesa ${selectedTableNumber}`, type: 'error' });
      return;
    }

    if (cart.length > 0 && billingOrderIds.length === 0 && !loadedOrderId) {
      void handleSendCartToTable({ tableNumber, items: cart });
      return;
    }

    if (isSameSelectedTable) {
      if (billingOrderIds.length > 0) {
        setCart([]);
        setBillingOrderIds([]);
        setLoadedTableBaseCart(null);
        setSplitBillMode(false);
        setSplitSelections({});
      }
      setSelectedTableId(null);
      setSelectedTableNumber(null);
      setSelectedStaffId(null);
      setSelectedStaffName('');
      setLoadedOrderId(null);
      setLoadedOrderContext(null);
      setPosMode('simple');
      return;
    }

    if (tableOrders && tableOrders.length > 0) {
      loadTableToCart(tableOrders);
      return;
    }

    selectTableForCurrentCart(tableId, tableNumber);
  }

  async function applyDiscountCode() {
    try {
      const response = await fetch(
        `/api/discount-codes?code=${discountCode}&tenantId=${tenantId}`,
        { credentials: 'include' }
      );

      if (!response.ok) {
        setToast({ message: 'Código de descuento inválido', type: 'error' });
        return;
      }

      const data = await response.json();
      const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);

      let discountAmount = 0;
      if (data.promotion.type === 'percentage') {
        discountAmount = (subtotal * data.promotion.value) / 100;
        if (data.promotion.maxDiscount && discountAmount > data.promotion.maxDiscount) {
          discountAmount = data.promotion.maxDiscount;
        }
      } else if (data.promotion.type === 'fixed') {
        discountAmount = data.promotion.value;
      }

      setDiscount(discountAmount);
      setDiscountCode('');
    } catch (error) {
      console.error('Error applying discount:', error);
      setToast({ message: 'Error al aplicar código', type: 'error' });
    }
  }

  function handleShowReceipt(amountPaid?: number, printReceipt = printReceiptAfterPayment) {
    if (paymentInFlightRef.current || processingPayment) {
      return;
    }

    if (cartRecoveryRequired) {
      setToast({ message: 'Verifica la cuenta recuperada antes de cobrar.', type: 'error' });
      return;
    }

    if (cart.length === 0) {
      setToast({ message: 'El carrito está vacío', type: 'error' });
      return;
    }

    if (registerInPreviousPeriod && !canRegisterInPreviousPeriod) {
      setToast({ message: 'La fecha anterior solo se puede usar en ventas nuevas, sin una mesa o un recibo cargado.', type: 'error' });
      setRegisterInPreviousPeriod(false);
      return;
    }
    if (registerInPreviousPeriod && selectedPreviousSaleDate !== getPreviousPOSSaleDate(restaurantTimeZone).dateKey) {
      setToast({ message: 'El día cambió. Selecciona de nuevo la fecha del día anterior antes de cobrar.', type: 'error' });
      setRegisterInPreviousPeriod(false);
      setSaleDateClock(Date.now());
      return;
    }
    if (registerInPreviousPeriod && !isOnline) {
      setToast({ message: 'Necesitas conexión para registrar una venta con fecha anterior. El carrito se conserva.', type: 'error' });
      return;
    }

    if (!loadedOrderId && !selectedTableId && posOrderType === 'delivery' && deliveryEnabled && !selectedDeliveryZone) {
      setToast({ message: 'Selecciona el valor del domicilio antes de terminar la venta', type: 'error' });
      return;
    }

    setPendingPaymentData({ amountPaid });
    processPaymentAfterReceipt(amountPaid, printReceipt);
  }

  async function handlePrintPreBill() {
    if (printingPreBill || processingPayment) return;

    const itemsToPrint = splitBillMode && billingOrderIds.length > 0 ? splitPaymentItems : cart;
    if (itemsToPrint.length === 0) {
      setToast({
        message: splitBillMode ? 'Selecciona productos para imprimir la cuenta dividida' : 'Agrega productos antes de imprimir la cuenta',
        type: 'error',
      });
      return;
    }

    if (!hasRequiredDeliveryZone) {
      setToast({ message: 'Selecciona el valor del domicilio antes de imprimir la cuenta', type: 'error' });
      return;
    }

    try {
      setPrintingPreBill(true);
      const settings = await fetchReceiptPrinterSettings();
      if (!settings?.default_receipt_printer_id) {
        setToast({ message: 'No hay impresora de recibos configurada', type: 'error' });
        return;
      }

      const orderLabel = splitBillMode && selectedTableNumber
        ? `Cuenta Mesa ${selectedTableNumber} dividida`
        : selectedTableNumber
          ? `Cuenta Mesa ${selectedTableNumber}`
          : loadedOrderContext?.orderNumber
            ? `Cuenta ${loadedOrderContext.orderNumber}`
            : 'Cuenta TPV';

      await printReceipt(tenantId, settings.default_receipt_printer_id, {
        orderId: loadedOrderId || billingOrderIds[0] || `prebill-${Date.now()}`,
        orderNumber: orderLabel,
        receiptKind: 'prebill',
        restaurantName: settings.display_name || restaurantName,
        restaurantPhone: settings.phone || restaurantPhone,
        items: itemsToPrint.map((item) => ({
          menu_item_id: item.menu_item_id,
          name: item.name,
          price: Number(item.price) || 0,
          quantity: Number(item.quantity) || 0,
        })),
        subtotal: activeSubtotal,
        discount: activeDiscount,
        tax: taxAmount,
        taxRate,
        taxIncluded,
        deliveryFee: splitBillMode ? 0 : cartDeliveryFee,
        total,
        change: 0,
        paymentMethod: null,
        currencyInfo,
        timestamp: new Date().toISOString(),
        waiterName: selectedStaffName || undefined,
        tableNumber: selectedTableNumber || undefined,
        openCashDrawer: false,
      });

      setToast({ message: 'Cuenta impresa para revisar', type: 'success' });
    } catch (error) {
      setToast({
        message: `No se pudo imprimir la cuenta: ${error instanceof Error ? error.message : String(error)}`,
        type: 'error',
      });
    } finally {
      setPrintingPreBill(false);
    }
  }

  async function handleSendCartToTable(target?: { tableNumber?: number | null; items?: CartItem[] }) {
    if (sendToTableInFlightRef.current) return;

    const itemsToSend = target?.items ? cloneCartItems(target.items) : cloneCartItems(cart);
    const targetTableNumber = target?.tableNumber ?? selectedTableNumber;
    if (itemsToSend.length === 0) {
      setToast({ message: 'Agrega productos antes de enviar a mesa', type: 'error' });
      return;
    }

    if (!targetTableNumber) {
      setToast({ message: 'Selecciona una mesa para enviar la comanda', type: 'error' });
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setToast({ message: 'Para enviar productos a mesa necesitas internet', type: 'error' });
      return;
    }

    const tableNumber = targetTableNumber;
    const waiterName = DEFAULT_POS_WAITER_NAME;
    const optimisticOrderId = `optimistic-table-${Date.now()}`;
    const previousCart = cart;
    const previousTableId = selectedTableId;
    const previousTableNumber = selectedTableNumber;
    const previousStaffId = selectedStaffId;
    const previousStaffName = selectedStaffName;
    const previousBillingOrderIds = billingOrderIds;
    const previousLoadedTableBaseCart = loadedTableBaseCart ? cloneCartItems(loadedTableBaseCart) : null;
    const previousPosMode = posMode;
    const previousDiscount = discount;
    const previousDiscountCode = discountCode;
    const previousTip = tip;
    const previousPaymentMethod = paymentMethod;
    const orderSubtotal = itemsToSend.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
    const formattedItems = itemsToSend.map(item => ({
      menu_item_id: item.is_manual ? null : item.menu_item_id,
      is_manual: item.is_manual === true,
      name: item.name,
      price: item.price,
      qty: item.quantity,
      notes: item.notes || null,
    }));
    const optimisticOrder: DineInOrder = {
      id: optimisticOrderId,
      order_number: `Mesa ${tableNumber}`,
      table_number: tableNumber,
      waiter_name: waiterName || null,
      total: orderSubtotal,
      payment_status: 'pending',
      status: 'pending',
      created_at: new Date().toISOString(),
      items: formattedItems,
    };

    try {
      sendToTableInFlightRef.current = true;
      dineInMutationVersionRef.current += 1;
      setSendingToTable(true);
      mutedDineInOrderIdsRef.current.add(optimisticOrderId);
      mutedDineInTablesUntilRef.current.set(tableNumber, Date.now() + POS_DINE_IN_MUTE_MS);
      knownDineInOrderIds.current.add(optimisticOrderId);
      setDineInOrders(current => [optimisticOrder, ...current]);
      setToast({ message: `Enviando a Mesa ${tableNumber}...`, type: 'success' });
      invalidatePendingCartSync();
      invalidatePendingTableCartSync();
      setCart([]);
      setDiscount(0);
      setDiscountCode('');
      setTip(0);
      setPaymentMethod('cash');
      setSelectedTableId(null);
      setSelectedTableNumber(null);
      setSelectedStaffId(null);
      setSelectedStaffName('');
      setBillingOrderIds([]);
      setLoadedTableBaseCart(null);
      setLoadedOrderId(null);
      setLoadedOrderContext(null);
      setLoadedOrderIds([]);
      setPosMode('simple');

      if (typeof window !== 'undefined') {
        localStorage.removeItem(`pos-cart-state-${tenantId}`);
        localStorage.removeItem(`pos-cart-${tenantId}`);
        localStorage.removeItem(`pos-discount-${tenantId}`);
        localStorage.removeItem(`pos-discount-code-${tenantId}`);
      }

      const csrfToken = await getFreshCSRFToken();

      const response = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
        credentials: 'include',
        body: JSON.stringify({
          tenantId,
          tenantSlug: tenantSlug || null,
          customerInfo: {
            name: `Mesa ${tableNumber}`,
            email: null,
            phone: 'N/A',
          },
          items: formattedItems,
          paymentMethod: null,
          deliveryType: 'dine-in',
          deliveryAddress: null,
          waiterName: waiterName || null,
          tableNumber,
          notes: 'Comanda enviada desde TPV',
          source: 'pos',
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || 'No se pudo enviar la comanda');
      }

      const savedOrder = await response.json().catch(() => null);
      if (savedOrder?.orderId) {
        mutedDineInOrderIdsRef.current.delete(optimisticOrderId);
        mutedDineInOrderIdsRef.current.add(savedOrder.orderId);
        mutedDineInTablesUntilRef.current.set(tableNumber, Date.now() + POS_DINE_IN_MUTE_MS);
        setDineInOrders((current) => reconcileSavedDineInOrder(
          current,
          [optimisticOrderId],
          savedOrder.orderId,
          savedOrder.orderNumber,
        ));
        knownDineInOrderIds.current.add(savedOrder.orderId);
      }

      setToast({ message: `Productos enviados a Mesa ${tableNumber}`, type: 'success' });
      void enqueueCartRemoteSync(() => abandonCart(tenantId, cartClient)).catch((cartError) => {
        console.warn('POS cart cleanup after table send failed:', cartError);
      });
    } catch (error) {
      console.error('Error sending table order:', error);
      mutedDineInOrderIdsRef.current.delete(optimisticOrderId);
      mutedDineInTablesUntilRef.current.delete(tableNumber);
      setDineInOrders(current => current.filter(order => order.id !== optimisticOrderId));
      setCart(previousCart);
      setDiscount(previousDiscount);
      setDiscountCode(previousDiscountCode);
      setTip(previousTip);
      setPaymentMethod(previousPaymentMethod);
      setSelectedTableId(previousTableId);
      setSelectedTableNumber(previousTableNumber);
      setSelectedStaffId(previousStaffId);
      setSelectedStaffName(previousStaffName);
      setBillingOrderIds(previousBillingOrderIds);
      setLoadedTableBaseCart(previousLoadedTableBaseCart);
      setPosMode(previousPosMode || 'table');
      setToast({
        message: 'Error al enviar a mesa: ' + (error instanceof Error ? error.message : 'Error desconocido'),
        type: 'error',
      });
    } finally {
      setSendingToTable(false);
      sendToTableInFlightRef.current = false;
      dineInMutationVersionRef.current += 1;
      void fetchDineInOrders({ notify: false });
    }
  }

  async function processPaymentAfterReceipt(amountPaid?: number, printCustomerReceipt = printReceiptAfterPayment) {
    if (cartRecoveryRequired || paymentInFlightRef.current) return;
    if (!loadedOrderId && !selectedTableId && posOrderType === 'delivery' && deliveryEnabled && !selectedDeliveryZone) {
      setToast({ message: 'Selecciona el valor del domicilio antes de terminar la venta', type: 'error' });
      return;
    }
    paymentInFlightRef.current = true;
    if (billingOrderIds.length > 0) dineInMutationVersionRef.current += 1;
    let releasePaymentLockDelay = 0;

    try {
      setProcessingPayment(true);
      let receiptOrderId: string | null = null;
      let receiptOrderNumber: string | null = null;
      let receiptTimestamp = new Date().toISOString();
      let savedOfflineSale = false;
      let keepSplitTableOpen = false;
      let splitRemainingOrders: DineInOrder[] = [];
      const printerWarnings: string[] = [];
      let receiptItems = cart.map(item => ({ ...item }));
      let receiptSubtotal = subtotal;
      let receiptTax = taxAmount;
      let receiptDeliveryFee = activeDeliveryFee;
      let receiptTotal = total;
      let receiptDeliveryType = selectedTableId ? 'dine-in' : posOrderType;
      let receiptTableNumber: number | undefined = selectedTableNumber || undefined;
      let receiptPaymentMethod: PaymentMethod = paymentMethod;
      let shouldOpenCashDrawer = paymentMethod === 'cash' || paymentMethod === 'mixed';
      let editedPaidReceipt = false;
      let paymentCSRFToken: string | null = null;
      const getPaymentCSRFToken = async () => {
        if (!paymentCSRFToken) {
          paymentCSRFToken = await getFreshCSRFToken();
        }
        return paymentCSRFToken;
      };

      if (loadedOrderId) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          throw new Error('Para modificar o cobrar un pedido ya creado necesitas internet. Las ventas nuevas del TPV si pueden cobrarse offline.');
        }

        const formattedItems = cart.map(item => ({
          menu_item_id: item.is_manual ? null : item.menu_item_id,
          is_manual: item.is_manual === true,
          name: item.name,
          price: item.price,
          qty: item.quantity,
          notes: item.notes || null,
        }));
        const loadedTaxableSubtotal = Math.max(0, subtotal - discount);
        const loadedTax = calculateTaxAmount(loadedTaxableSubtotal, taxRate, taxIncluded);
        const loadedDeliveryFee = Number(loadedOrderContext?.deliveryFee || 0);
        const loadedTotal = loadedTaxableSubtotal + (taxIncluded ? 0 : loadedTax) + loadedDeliveryFee + tip;
        const wasPaidReceipt = loadedOrderContext?.paymentStatus === 'paid';
        editedPaidReceipt = wasPaidReceipt;
        receiptPaymentMethod = paymentMethod;
        shouldOpenCashDrawer = !wasPaidReceipt && (receiptPaymentMethod === 'cash' || receiptPaymentMethod === 'mixed');

        receiptSubtotal = subtotal;
        receiptTax = loadedTax;
        receiptDeliveryFee = loadedDeliveryFee;
        receiptTotal = loadedTotal;
        receiptDeliveryType = loadedOrderContext?.deliveryType || receiptDeliveryType;
        receiptTableNumber = loadedOrderContext?.tableNumber ?? receiptTableNumber;
        const loadedPaymentBreakdown = buildPaymentBreakdown(receiptPaymentMethod, loadedTotal, amountPaid);

        // Existing orders can be charged or edited from the same cart.
        const csrfToken = await getPaymentCSRFToken();
        const response = await fetchPOSPayment(`/api/orders/${loadedOrderId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
          credentials: 'include',
          body: JSON.stringify({
            tenantId,
            items: formattedItems,
            subtotal,
            tax: loadedTax,
            delivery_fee: loadedDeliveryFee,
            total: loadedTotal,
            delivery_type: receiptDeliveryType,
            payment_status: 'paid',
            status: wasPaidReceipt ? (loadedOrderContext?.status || undefined) : 'confirmed',
            payment_method: receiptPaymentMethod,
            payment_breakdown: loadedPaymentBreakdown,
            edit_reason: wasPaidReceipt
              ? (selectedStaffName ? `Recibo editado desde TPV por ${selectedStaffName}` : 'Recibo editado desde TPV')
              : (selectedStaffName ? `Pedido cobrado desde TPV por ${selectedStaffName}` : 'Pedido cobrado desde TPV'),
          }),
        });

        if (!response.ok) {
          const errorData = await response.json();
          throw new Error(errorData.error || 'Failed to update payment');
        }

        const updatedOrder = await response.json();
        receiptOrderId = updatedOrder?.order?.id || loadedOrderId;
        receiptOrderNumber = updatedOrder?.order?.order_number || null;
        const paidOrderId = loadedOrderId;
        setIncomingOrders((orders) => orders.filter((order) => order.id !== paidOrderId));
        setLoadedOrderId(null);
        setLoadedOrderContext(null);
        void fetchIncomingOrders();
      } else if (billingOrderIds.length > 0 && splitBillMode && splitPaymentItems.length > 0) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          throw new Error('Para cobrar pagos divididos de mesa necesitas internet.');
        }

        if (!selectedTableNumber) {
          throw new Error('Carga una mesa antes de dividir el pago.');
        }

        const csrfToken = await getPaymentCSRFToken();

        const splitFormattedItems = splitPaymentItems.map((item) => ({
          menu_item_id: item.is_manual ? null : item.menu_item_id,
          is_manual: item.is_manual === true,
          name: item.name,
          price: item.price,
          qty: item.quantity,
          notes: item.notes || null,
        }));
        const splitPaymentBreakdown = buildPaymentBreakdown(paymentMethod, receiptTotal, amountPaid);
        const splitResponse = await fetchPOSPayment('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
          credentials: 'include',
          body: JSON.stringify({
            tenantId,
            tenantSlug: tenantSlug || null,
            customerInfo: {
              name: `Mesa ${selectedTableNumber} - pago dividido`,
              email: null,
              phone: 'N/A',
            },
            items: splitFormattedItems,
            paymentMethod,
            paymentBreakdown: splitPaymentBreakdown,
            deliveryType: 'dine-in',
            deliveryAddress: null,
            waiterName: selectedStaffName || null,
            tableNumber: selectedTableNumber,
            notes: `Pago dividido de Mesa ${selectedTableNumber}`,
            source: 'pos',
            skipOrderItems: true,
          }),
        });

        if (!splitResponse.ok) {
          const errorData = await splitResponse.json().catch(() => ({}));
          throw new Error(errorData.error || 'No se pudo cobrar el pago dividido');
        }

        const splitCreatedOrder = await splitResponse.json().catch(() => ({}));
        const remainingSelections = getPOSItemQuantities(splitPaymentItems);
        const remainingBillingOrderIds: string[] = [];
        const nextTableOrders: DineInOrder[] = [];
        const closedSplitOrderIds: string[] = [];

        for (const orderId of billingOrderIds) {
          const tableOrder = dineInOrders.find((order) => order.id === orderId);
          if (!tableOrder) continue;

          const nextItems = ((tableOrder.items || [])
            .map((item) => {
              const key = getOrderItemKey(item);
              const qty = getOrderItemQty(item);
              const selectedQty = Math.min(qty, remainingSelections.get(key) || 0);
              if (selectedQty > 0) {
                remainingSelections.set(key, Math.max(0, (remainingSelections.get(key) || 0) - selectedQty));
              }

              const remainingQty = qty - selectedQty;
              return remainingQty > 0
                ? { ...item, qty: remainingQty, quantity: remainingQty }
                : null;
            })
            .filter(Boolean)) as DineInOrder['items'];

          const nextSubtotal = getOrderItemsTotal(nextItems);
          const nextTax = calculateTaxAmount(nextSubtotal, taxRate, taxIncluded);
          const nextTotal = nextSubtotal + (taxIncluded ? 0 : nextTax);
          const isEmptyOrder = nextItems.length === 0;

          const updateResponse = await fetchPOSPayment(`/api/orders/${orderId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken },
            credentials: 'include',
            body: JSON.stringify({
              tenantId,
              items: nextItems,
              subtotal: nextSubtotal,
              tax: nextTax,
              delivery_fee: 0,
              total: nextTotal,
              status: isEmptyOrder ? 'cancelled' : tableOrder.status,
              cancel_reason: isEmptyOrder ? `Mesa ${selectedTableNumber}: productos cobrados en pago dividido` : undefined,
              edit_reason: `Mesa ${selectedTableNumber}: productos cobrados en pago dividido`,
            }),
          });

          if (!updateResponse.ok) {
            const errorData = await updateResponse.json().catch(() => ({}));
            throw new Error(errorData.error || 'No se pudo actualizar la mesa despues del pago dividido');
          }

          if (!isEmptyOrder) {
            remainingBillingOrderIds.push(orderId);
            nextTableOrders.push({
              ...tableOrder,
              items: nextItems,
              subtotal: nextSubtotal,
              tax: nextTax,
              total: nextTotal,
            } as DineInOrder);
          } else {
            closedSplitOrderIds.push(orderId);
          }
        }

        receiptItems = splitPaymentItems.map((item) => ({ ...item }));
        receiptSubtotal = splitSubtotal;
        receiptTax = taxAmount;
        receiptDeliveryFee = 0;
        receiptTotal = total;
        receiptDeliveryType = 'dine-in';
        receiptTableNumber = selectedTableNumber;
        receiptPaymentMethod = paymentMethod;
        receiptOrderId = splitCreatedOrder?.orderId || null;
        receiptOrderNumber = splitCreatedOrder?.orderNumber || `Mesa ${selectedTableNumber}`;
        setBillingOrderIds(remainingBillingOrderIds);
        setSplitBillMode(false);
        setSplitSelections({});
        rememberLocallyClosedDineInOrders(closedSplitOrderIds);
        keepSplitTableOpen = nextTableOrders.length > 0;
        splitRemainingOrders = nextTableOrders;
        void fetchDineInOrders();
      } else if (billingOrderIds.length > 0) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          throw new Error('Para cobrar mesas abiertas necesitas internet. Las ventas nuevas del TPV si pueden cobrarse offline.');
        }

        // Billing existing table orders — mark as paid, no new order created.
        // Kitchen progress is independent: paying must not remove pending items from KDS.
        const paidTableOrderIds = [...billingOrderIds];
        const paidTableOrders = billingTableOrders;
        const paidTableItems = mergeOrdersToCart(paidTableOrders);
        const paidTableSubtotal = paidTableOrders.reduce(
          (sum, order) => sum + getOrderItemsTotal(order.items || []),
          0
        );
        const paidTableTax = calculateTaxAmount(paidTableSubtotal, taxRate, taxIncluded);
        const paidTableTotal = paidTableSubtotal + (taxIncluded ? 0 : paidTableTax) + tip;
        receiptItems = paidTableItems;
        receiptSubtotal = paidTableSubtotal;
        receiptTax = paidTableTax;
        receiptDeliveryFee = 0;
        receiptTotal = paidTableTotal;
        receiptDeliveryType = 'dine-in';
        receiptTableNumber = selectedTableNumber || undefined;
        receiptPaymentMethod = paymentMethod;
        const tableCashTotal = paymentMethod === 'mixed'
          ? Math.round((Number(amountPaid) || 0) * 100) / 100
          : 0;
        let remainingTableCash = tableCashTotal;

        for (let index = 0; index < billingOrderIds.length; index++) {
          const orderId = billingOrderIds[index];
          const tableOrder = paidTableOrders.find((order) => order.id === orderId);
          const orderTotal = Number(tableOrder?.total || 0);
          const isLastOrder = index === billingOrderIds.length - 1;
          const orderCash = paymentMethod === 'mixed'
            ? Math.min(orderTotal, isLastOrder ? remainingTableCash : Math.round((tableCashTotal * (orderTotal / Math.max(1, receiptTotal))) * 100) / 100)
            : 0;
          remainingTableCash = Math.round((remainingTableCash - orderCash) * 100) / 100;

          const paidResponse = await fetchPOSPayment(`/api/orders/${orderId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-csrf-token': await getPaymentCSRFToken() },
            credentials: 'include',
            body: JSON.stringify({
              tenantId,
              payment_status: 'paid',
              payment_method: paymentMethod,
              payment_breakdown: paymentMethod === 'mixed'
                ? buildPaymentBreakdown(paymentMethod, orderTotal, orderCash)
                : null,
            }),
          });

          if (!paidResponse.ok) {
            const errorData = await paidResponse.json().catch(() => ({}));
            throw new Error(errorData.error || 'No se pudo marcar la mesa como pagada');
          }
        }
        rememberLocallyClosedDineInOrders(paidTableOrderIds);
        if (selectedTableNumber) {
          optimisticTableOrderIdsRef.current.delete(selectedTableNumber);
        }
        receiptOrderId = paidTableOrderIds[0] || null;
        receiptOrderNumber = selectedTableNumber ? `Mesa ${selectedTableNumber}` : 'Cuenta salon';
        setBillingOrderIds([]);
        void fetchDineInOrders();
      } else {
        // New POS order — create via API
        const formattedItems = cart.map(item => ({
          menu_item_id: item.is_manual ? null : item.menu_item_id,
          is_manual: item.is_manual === true,
          name: item.name,
          price: item.price,
          qty: item.quantity,
          notes: item.notes || null,
        }));

        const orderPayload = {
          tenantId,
          tenantSlug: tenantSlug || null,
          customerInfo: {
            name: 'POS Counter',
            email: null,
            phone: 'N/A',
          },
          items: formattedItems,
          paymentMethod,
          paymentBreakdown: buildPaymentBreakdown(paymentMethod, total, amountPaid),
          deliveryType: selectedTableId ? 'dine-in' : posOrderType,
          deliveryAddress: posOrderType === 'delivery'
            ? `Pedido telefonico desde TPV${selectedDeliveryZone?.name ? ` - ${selectedDeliveryZone.name}` : ''}`
            : null,
          deliveryFee: activeDeliveryFee,
          deliveryZoneId: selectedDeliveryZone?.id || null,
          deliveryZoneName: selectedDeliveryZone?.name || null,
          waiterName: selectedStaffName || null,
          tableNumber: selectedTableNumber || null,
          tip: tip > 0 ? tip : null,
          notes: discount > 0 ? `Descuento: $${discount.toFixed(2)}` : null,
          amountPaid: paymentMethod === 'cash' || paymentMethod === 'mixed' ? amountPaid : null,
          source: 'pos',
          businessDateMode: registerInPreviousPeriod ? 'previous_day' : undefined,
          businessDate: registerInPreviousPeriod ? selectedPreviousSaleDate : undefined,
        };

        const saveSaleOffline = async () => {
          if (registerInPreviousPeriod) {
            throw new Error('Para registrar una venta en turno anterior necesitas internet.');
          }

          if (paymentMethod === 'mixed') {
            throw new Error('El pago mixto necesita internet para quedar dividido correctamente en el cierre.');
          }

          const offlineOrder = await saveOfflinePOSOrder({
            ...orderPayload,
            paymentMethod,
            deliveryType: selectedTableId ? 'dine-in' : posOrderType,
            items: formattedItems.map((item) => ({
              menu_item_id: item.is_manual ? null : item.menu_item_id,
              is_manual: item.is_manual === true,
              name: item.name,
              price: item.price,
              quantity: item.qty,
              notes: item.notes,
            })),
            subtotal,
            discount,
            total,
            amountPaid: paymentMethod === 'cash' ? amountPaid : null,
          });

          receiptOrderId = offlineOrder.id;
          receiptOrderNumber = offlineOrder.orderNumber;
          savedOfflineSale = true;
          printerWarnings.push('Venta local guardada y pendiente de sincronizar');
          await refreshOfflinePendingCount();
        };

        const canUseLocalFirstCheckout =
          !registerInPreviousPeriod &&
          (paymentMethod === 'cash' || paymentMethod === 'stripe') &&
          !selectedTableId &&
          billingOrderIds.length === 0 &&
          !loadedOrderId;

        if (canUseLocalFirstCheckout) {
          await saveSaleOffline();
        } else {
          try {
            const response = await fetchPOSPayment('/api/orders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': await getPaymentCSRFToken() },
              credentials: 'include',
              body: JSON.stringify(orderPayload),
            });

            if (!response.ok) {
              const errorData = await response.json();
              throw new Error(errorData.error || 'Failed to process order');
            }

            const createdOrder = await response.json();
            if (createdOrder?.orderId) {
              receiptOrderId = createdOrder.orderId;
              receiptOrderNumber = createdOrder.orderNumber || null;
              if (registerInPreviousPeriod && typeof createdOrder.createdAt === 'string') receiptTimestamp = createdOrder.createdAt;
            }
          } catch (orderError) {
            // A lost response is not proof of a failed insert. Creating another
            // offline order here could charge the same sale twice on recovery.
            if (orderError instanceof POSPaymentConfirmationError) throw orderError;
            if (!isNetworkPaymentError(orderError)) throw orderError;
            await saveSaleOffline();
          }
        }
      }

      const receiptSnapshot = {
        orderId: receiptOrderId,
        timestamp: receiptTimestamp,
        orderNumber: receiptOrderNumber || 'POS',
        items: receiptItems,
        subtotal: receiptSubtotal,
        discount,
        tax: receiptTax,
        taxRate,
        taxIncluded,
        deliveryFee: receiptDeliveryFee,
        total: receiptTotal,
        amountPaid: shouldOpenCashDrawer && !editedPaidReceipt ? amountPaid : undefined,
        change: receiptPaymentMethod === 'cash' && shouldOpenCashDrawer && !editedPaidReceipt ? (amountPaid || 0) - receiptTotal : 0,
        currencyInfo,
        waiterName: selectedStaffName || undefined,
        tableNumber: receiptTableNumber,
        paymentMethod: receiptPaymentMethod,
        paymentBreakdown: buildPaymentBreakdown(receiptPaymentMethod, receiptTotal, amountPaid) || undefined,
        openCashDrawer: shouldOpenCashDrawer,
        deliveryType: receiptDeliveryType,
        notes: discount > 0 ? `Descuento: $${discount.toFixed(2)}` : null,
      };

      if (receiptSnapshot.orderId) {
        rememberLastSaleReceipt({
          orderId: receiptSnapshot.orderId,
          orderNumber: receiptSnapshot.orderNumber,
          restaurantName,
          restaurantPhone,
          items: receiptSnapshot.items,
          subtotal: receiptSnapshot.subtotal,
          discount: receiptSnapshot.discount,
          tax: receiptSnapshot.tax,
          taxRate: receiptSnapshot.taxRate,
          taxIncluded: receiptSnapshot.taxIncluded,
          deliveryFee: receiptSnapshot.deliveryFee,
          total: receiptSnapshot.total,
          amountPaid: receiptSnapshot.amountPaid,
          change: receiptSnapshot.change,
          paymentMethod: receiptSnapshot.paymentMethod,
          paymentBreakdown: receiptSnapshot.paymentBreakdown,
          currencyInfo: receiptSnapshot.currencyInfo,
          timestamp: receiptSnapshot.timestamp,
          waiterName: receiptSnapshot.waiterName,
          tableNumber: receiptSnapshot.tableNumber,
          notes: receiptSnapshot.notes,
          openCashDrawer: false,
        });
      }

      const printInBackground = async () => {
        const backgroundWarnings: string[] = [];
        let settings: any = null;
        const printerSettingsKey = `eccofood-pos-printer-settings-${tenantId}`;
        if (typeof window !== 'undefined') {
          try {
            const cachedSettings = localStorage.getItem(printerSettingsKey);
            settings = cachedSettings ? JSON.parse(cachedSettings) : null;
          } catch {
            settings = null;
          }
        }

        const fetchPrinterSettings = async () => {
          const result = await supabase
            .from('restaurant_settings')
            .select('default_receipt_printer_id, kitchen_printer_id, printer_auto_print, display_name, phone')
            .eq('tenant_id', tenantId)
            .maybeSingle();

          if (result.error) throw new Error(result.error.message);
          if (result.data?.default_receipt_printer_id && typeof window !== 'undefined') {
            localStorage.setItem(printerSettingsKey, JSON.stringify(result.data));
          }
          return result.data;
        };

        if (printCustomerReceipt) {
          if (settings) {
            void fetchPrinterSettings().catch(() => {});
          } else {
            try {
              settings = await fetchPrinterSettings();
            } catch (settingsError) {
              backgroundWarnings.push(`No se pudo leer configuracion de impresora: ${settingsError instanceof Error ? settingsError.message : String(settingsError)}`);
            }
          }
        }

        let receiptPrintedWithDrawer = false;
        try {
          if (!printCustomerReceipt) {
            // Receipt intentionally skipped for this sale.
          } else if (!settings?.default_receipt_printer_id) {
            backgroundWarnings.push('No hay impresora predeterminada');
          } else if (receiptSnapshot.orderId) {
            try {
              const now = Date.now();
              for (const [orderId, printedAt] of autoPrintedReceiptIdsRef.current.entries()) {
                if (now - printedAt > 30000) autoPrintedReceiptIdsRef.current.delete(orderId);
              }

              const lastPrintedAt = autoPrintedReceiptIdsRef.current.get(receiptSnapshot.orderId);
              if (lastPrintedAt && now - lastPrintedAt < 10000) {
                return;
              }
              autoPrintedReceiptIdsRef.current.set(receiptSnapshot.orderId, now);

              await printReceipt(tenantId, settings.default_receipt_printer_id, {
                orderId: receiptSnapshot.orderId,
                timestamp: receiptSnapshot.timestamp,
                orderNumber: receiptSnapshot.orderNumber,
                restaurantName: settings?.display_name || restaurantName,
                restaurantPhone: settings?.phone || restaurantPhone,
                items: receiptSnapshot.items,
                subtotal: receiptSnapshot.subtotal,
                discount: receiptSnapshot.discount,
                tax: receiptSnapshot.tax,
                taxRate: receiptSnapshot.taxRate,
                taxIncluded: receiptSnapshot.taxIncluded,
                deliveryFee: receiptSnapshot.deliveryFee,
                total: receiptSnapshot.total,
                amountPaid: receiptSnapshot.amountPaid,
                change: receiptSnapshot.change,
                paymentMethod: receiptSnapshot.paymentMethod,
                paymentBreakdown: receiptSnapshot.paymentBreakdown,
                currencyInfo: receiptSnapshot.currencyInfo,
                waiterName: receiptSnapshot.waiterName,
                tableNumber: receiptSnapshot.tableNumber,
                openCashDrawer: receiptSnapshot.openCashDrawer,
              });
              receiptPrintedWithDrawer = receiptSnapshot.openCashDrawer;
            } catch (printError) {
              backgroundWarnings.push(`Recibo no impreso: ${printError instanceof Error ? printError.message : String(printError)}`);
            }
          } else {
            backgroundWarnings.push('No se pudo identificar el pedido para imprimir');
          }
        } catch (printFlowError) {
          backgroundWarnings.push(`No se pudo preparar el recibo: ${printFlowError instanceof Error ? printFlowError.message : String(printFlowError)}`);
        }

        if (receiptSnapshot.openCashDrawer) {
          try {
            if (!receiptPrintedWithDrawer) {
              await openCashDrawer(tenantId);
            }
          } catch (drawerError) {
            backgroundWarnings.push(`Cajon no abierto: ${drawerError instanceof Error ? drawerError.message : String(drawerError)}`);
          }
        }

        if (backgroundWarnings.length > 0) {
          setToast({
            message: `Venta guardada. ${backgroundWarnings.slice(0, 2).join(' | ')}`,
            type: 'error',
          });
        } else if (!savedOfflineSale) {
          setToast({
            message: printCustomerReceipt
              ? (receiptSnapshot.openCashDrawer ? 'Recibo impreso y cajon abierto' : 'Recibo impreso')
              : (receiptSnapshot.openCashDrawer ? 'Venta guardada sin recibo. Cajon abierto' : 'Venta guardada sin recibo'),
            type: 'success',
          });
        }
      };

      const startPrintInBackground = () => {
        if (typeof window !== 'undefined') {
          window.setTimeout(() => {
            void printInBackground();
          }, 0);
          return;
        }

        void printInBackground();
      };

      if (keepSplitTableOpen && splitRemainingOrders.length > 0) {
        loadTableToCart(splitRemainingOrders, { afterSplitPayment: true });
        setDiscount(0);
        setDiscountCode('');
        setTip(0);
        setPendingPaymentData(null);
        setPaymentMethod('cash');
        setSplitBillMode(false);
        setSplitSelections({});
      } else {
        // Clear cart and reset all states
        invalidatePendingCartSync();
        invalidatePendingTableCartSync();
        setCart([]);
        setDiscount(0);
        setDiscountCode('');
        setTip(0);
        setPendingPaymentData(null);
        setLoadedOrderId(null);
        setLoadedOrderContext(null);
        setPaymentMethod('cash');
        setSelectedCategory(categories[0]?.id ?? null);
        setSearchQuery('');
        setSelectedTableId(null);
        setSelectedTableNumber(null);
        setSelectedStaffId(null);
        setSelectedStaffName('');
        setRegisterInPreviousPeriod(false);
        setPosMode('simple');
        setPosOrderType('takeaway');
        setSelectedDeliveryZoneId(null);
        setSplitBillMode(false);
        setSplitSelections({});

        if (typeof window !== 'undefined') {
          localStorage.removeItem(`pos-cart-${tenantId}`);
          localStorage.removeItem(`pos-discount-${tenantId}`);
          localStorage.removeItem(`pos-discount-code-${tenantId}`);
        }
      }

      // Force remount of POSPayment component to reset its internal state
      setPaymentResetKey((value) => value + 1);

      // Show success toast (auto-closes after 3 seconds)
      setToast({
        message: savedOfflineSale
          ? (typeof navigator !== 'undefined' && navigator.onLine
              ? 'Venta cobrada al instante. Sincronizando con la nube...'
              : 'Venta cobrada en modo local. Se subira sola cuando vuelva internet.')
          : printCustomerReceipt
            ? 'Venta guardada. Imprimiendo recibo...'
            : (shouldOpenCashDrawer ? 'Venta guardada. Abriendo cajon...' : 'Venta guardada sin imprimir recibo.'),
        type: 'success',
      });
      startPrintInBackground();
      void (async () => {
        // Cart housekeeping can stall independently of the orders API.
        // A saved local sale must still be uploaded while that write waits.
        void enqueueCartRemoteSync(() => abandonCart(tenantId, cartClient)).catch((cartError) => {
          console.warn('POS cart cleanup failed:', cartError);
        });
        if (savedOfflineSale && typeof navigator !== 'undefined' && navigator.onLine) {
          await syncOfflineSales(false);
        }
        await refreshOfflinePendingCount();
        await refreshPendingCashClosing();
      })().catch((cleanupError) => {
        console.warn('POS post-payment cleanup failed:', cleanupError);
      });
    } catch (error) {
      console.error('Error processing payment:', error);
      setToast({
        message: 'Error al procesar el pago: ' + (error instanceof Error ? error.message : 'Error desconocido'),
        type: 'error',
        duration: error instanceof POSPaymentConfirmationError ? 20_000 : undefined,
      });
    } finally {
      setProcessingPayment(false);
      window.setTimeout(() => {
        paymentInFlightRef.current = false;
        if (billingOrderIds.length > 0) {
          dineInMutationVersionRef.current += 1;
          void fetchDineInOrders({ notify: false });
        }
      }, releasePaymentLockDelay);
    }
  }

  const filteredMenu = menu.filter((item) => {
    const matchesCategory = selectedCategory ? item.category_id === selectedCategory : categories.length === 0;
    const matchesSearch = item.name.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesCategory && matchesSearch;
  });
  const canReorderProducts = productOrderUnlocked && Boolean(selectedCategory) && searchQuery.trim().length === 0;

  async function saveProductOrderForCategory(categoryId: string, orderedItems: MenuItem[]) {
    setSavingProductOrder(true);
    try {
      const response = await fetch('/api/pos/menu-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId,
          categoryId,
          orderedIds: orderedItems.map((item) => item.id),
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload?.error || 'No se pudo guardar el orden');
      setToast({ message: 'Orden de productos guardado', type: 'success' });
    } catch (error) {
      setToast({
        message: `No se pudo guardar el orden: ${error instanceof Error ? error.message : 'Error desconocido'}`,
        type: 'error',
      });
      fetchMenuData();
    } finally {
      setSavingProductOrder(false);
    }
  }

  function handleProductDrop(targetProductId: string) {
    if (!canReorderProducts || !selectedCategory || !draggedProductId || draggedProductId === targetProductId) {
      setDraggedProductId(null);
      setDragOverProductId(null);
      return;
    }

    const categoryItems = menu.filter((item) => item.category_id === selectedCategory);
    const fromIndex = categoryItems.findIndex((item) => item.id === draggedProductId);
    const toIndex = categoryItems.findIndex((item) => item.id === targetProductId);
    if (fromIndex < 0 || toIndex < 0) {
      setDraggedProductId(null);
      setDragOverProductId(null);
      return;
    }

    const reorderedCategoryItems = [...categoryItems];
    const [movedItem] = reorderedCategoryItems.splice(fromIndex, 1);
    reorderedCategoryItems.splice(toIndex, 0, movedItem);
    const orderMap = new Map(reorderedCategoryItems.map((item, index) => [item.id, (index + 1) * 10]));

    setMenu((current) =>
      current
        .map((item) => (
          item.category_id === selectedCategory && orderMap.has(item.id)
            ? { ...item, sort_order: orderMap.get(item.id) || item.sort_order || 0 }
            : item
        ))
        .sort((a, b) => {
          if (a.category_id !== b.category_id) return String(a.category_id || '').localeCompare(String(b.category_id || ''));
          return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || a.name.localeCompare(b.name);
        })
    );

    setDraggedProductId(null);
    setDragOverProductId(null);
    saveProductOrderForCategory(selectedCategory, reorderedCategoryItems);
  }

  const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const billingTableOrders = useMemo(
    () => billingOrderIds
      .map((orderId) => dineInOrders.find((order) => order.id === orderId))
      .filter((order): order is DineInOrder => Boolean(order)),
    [billingOrderIds, dineInOrders]
  );
  const optimisticBillingTableOrders = useMemo(() => {
    if (!selectedTableNumber || splitBillMode) return [];
    const optimisticOrderId = optimisticTableOrderIdsRef.current.get(selectedTableNumber);
    if (!optimisticOrderId) return [];

    return dineInOrders.filter((order) =>
      order.id === optimisticOrderId &&
      order.table_number === selectedTableNumber &&
      !billingOrderIds.includes(order.id)
    );
  }, [billingOrderIds, dineInOrders, selectedTableNumber, splitBillMode]);
  const billingTableDisplayOrders = useMemo(
    () => [...billingTableOrders, ...optimisticBillingTableOrders],
    [billingTableOrders, optimisticBillingTableOrders]
  );
  const billingTableSubtotal = billingTableDisplayOrders.reduce(
    (sum, order) => sum + getOrderItemsTotal(order.items || []),
    0
  );
  const billingTableTax = calculateTaxAmount(billingTableSubtotal, taxRate, taxIncluded);
  const billingTableTotal = billingTableSubtotal + (taxIncluded ? 0 : billingTableTax);
  const splitPaymentItems = useMemo(() => {
    if (!splitBillMode || billingOrderIds.length === 0) return [];

    return cart
      .map((item) => {
        const selectedQty = Math.min(item.quantity, Math.max(0, Number(splitSelections[getPOSCartLineKey(item)] || 0)));
        return selectedQty > 0 ? { ...item, quantity: selectedQty } : null;
      })
      .filter((item): item is CartItem => Boolean(item));
  }, [billingOrderIds.length, cart, splitBillMode, splitSelections]);
  const splitSubtotal = splitPaymentItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const fullTableBillingMode = billingOrderIds.length > 0 && !splitBillMode;
  const activeSubtotal = splitBillMode && billingOrderIds.length > 0
    ? splitSubtotal
    : fullTableBillingMode
      ? subtotal
      : subtotal;
  const activeDiscount = billingOrderIds.length > 0 ? 0 : discount;
  const taxableSubtotal = Math.max(0, activeSubtotal - activeDiscount);
  const taxAmount = calculateTaxAmount(taxableSubtotal, taxRate, taxIncluded);
  const needsDeliveryZone = !loadedOrderId && !selectedTableId && posOrderType === 'delivery' && deliveryEnabled;
  const hasRequiredDeliveryZone = !needsDeliveryZone || Boolean(selectedDeliveryZone);
  const activeDeliveryFee = needsDeliveryZone ? Number(selectedDeliveryZone?.fee || 0) : 0;
  const loadedOrderDeliveryFee = loadedOrderId ? Number(loadedOrderContext?.deliveryFee || 0) : 0;
  const cartDeliveryFee = loadedOrderId ? loadedOrderDeliveryFee : activeDeliveryFee;
  const paymentBaseTotal = fullTableBillingMode
    ? taxableSubtotal + (taxIncluded ? 0 : taxAmount)
    : taxableSubtotal + (taxIncluded ? 0 : taxAmount) + (splitBillMode ? 0 : cartDeliveryFee);
  const total = paymentBaseTotal + tip;
  const editingPaidReceipt = loadedOrderContext?.paymentStatus === 'paid';
  const editedReceiptDeliveryFee = editingPaidReceipt ? loadedOrderDeliveryFee : cartDeliveryFee;
  const editedReceiptTotal = taxableSubtotal + (taxIncluded ? 0 : taxAmount) + editedReceiptDeliveryFee + tip;
  const editedReceiptDifference = editingPaidReceipt
    ? Math.round((editedReceiptTotal - Number(loadedOrderContext?.originalTotal || 0)) * 100) / 100
    : 0;
  const preBillDisabled =
    cart.length === 0 ||
    processingPayment ||
    printingPreBill ||
    (splitBillMode && splitPaymentItems.length === 0) ||
    !hasRequiredDeliveryZone ||
    tableCartSaving;

  const tableGroups = useMemo((): TableGroup[] => {
    const groups = new Map<number, DineInOrder[]>();

    uniqueDineInOrders(currentTableOrders).forEach(order => {
      if (!(order.items || []).some((item) => getOrderItemQty(item) > 0)) return;

      const tableNum = order.table_number ?? 0;
      if (!groups.has(tableNum)) groups.set(tableNum, []);
      groups.get(tableNum)!.push(order);
    });
    return Array.from(groups.entries()).map(([tableNumber, orders]) => ({
      tableNumber,
      orders,
      totalAmount: orders.reduce((sum, order) => {
        const orderSubtotal = getOrderItemsTotal(order.items || []);
        const orderTax = calculateTaxAmount(orderSubtotal, taxRate, taxIncluded);
        return sum + orderSubtotal + (taxIncluded ? 0 : orderTax);
      }, 0),
      itemCount: orders.reduce((sum, order) => sum + (order.items || []).reduce((s, item) => s + getOrderItemQty(item), 0), 0),
      waiters: [...new Set(orders.map(o => o.waiter_name).filter((w): w is string => Boolean(w)))],
      oldestOrder: orders.reduce((oldest, o) =>
        new Date(o.created_at) < new Date(oldest.created_at) ? o : oldest
      ),
      allItems: orders.flatMap(o => o.items || []),
    }));
  }, [currentTableOrders, taxIncluded, taxRate]);

  const cartQuantityMap = useMemo(() => {
    const map = new Map<string, number>();
    cart.forEach(item => map.set(item.menu_item_id, (map.get(item.menu_item_id) || 0) + item.quantity));
    return map;
  }, [cart]);
  const savedAccountButtonDisabled = cart.length > 0 && (processingPayment || !!loadedOrderId || billingOrderIds.length > 0);
  const syncStatusLabel = syncingOffline
    ? 'Sincronizando'
    : !isOnline
      ? 'Sin conexion / modo local'
      : offlinePendingCount > 0
        ? `${offlinePendingCount} pendiente${offlinePendingCount > 1 ? 's' : ''}`
        : 'Sincronizado';
  const syncStatusTitle = !isOnline
    ? 'Reintentar conexion. Las ventas locales se conservan en este dispositivo.'
    : offlinePendingCount > 0
      ? 'Hay ventas locales pendientes de sincronizar'
      : 'Todas las ventas locales estan sincronizadas';

  const openProductSearch = useCallback(() => {
    setQuickActionsOpen(false);
    setProductSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  useEffect(() => {
    if (!quickActionsOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!quickActionsRef.current?.contains(event.target as Node)) {
        setQuickActionsOpen(false);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [quickActionsOpen]);

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null) => {
      const element = target as HTMLElement | null;
      if (!element) return false;
      return (
        element.tagName === 'INPUT' ||
        element.tagName === 'TEXTAREA' ||
        element.isContentEditable
      );
    };

    const selectCategoryByOffset = (offset: number) => {
      const categoryIds = categories.map((category) => category.id);
      if (categoryIds.length === 0) return;
      const currentIndex = categoryIds.findIndex((id) => id === selectedCategory);
      const nextIndex = (Math.max(0, currentIndex) + offset + categoryIds.length) % categoryIds.length;
      setSelectedCategory(categoryIds[nextIndex]);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (showNewProduct || document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const key = event.key.toLowerCase();
      const editable = isEditableTarget(event.target);

      if (event.key === 'F2' || (!editable && event.key === '/')) {
        event.preventDefault();
        openProductSearch();
        return;
      }

      if (event.key === 'Escape') {
        if (editable) {
          (event.target as HTMLElement).blur();
        }
        setSearchQuery('');
        setProductSearchOpen(false);
        setQuickActionsOpen(false);
        setShowIncomingPanel(false);
        setShowDineInPanel(false);
        setShowFindPayPanel(false);
        setShowHeldAccountsPanel(false);
        return;
      }

      if (event.ctrlKey && !event.altKey && key === 'g') {
        event.preventDefault();
        if (!savedAccountButtonDisabled) {
          handleSavedAccountButton();
        }
        return;
      }

      if (editable) return;

      if (event.altKey && event.key === 'ArrowRight') {
        event.preventDefault();
        selectCategoryByOffset(1);
        return;
      }

      if (event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault();
        selectCategoryByOffset(-1);
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (paymentMethod === 'stripe') {
          handleShowReceipt();
        } else {
          setToast({ message: 'Escribe el dinero recibido y presiona Enter para cobrar.', type: 'error' });
        }
        return;
      }

      if (event.key === 'F9') {
        event.preventDefault();
        void reprintLastSaleReceipt();
        return;
      }

      if (event.key === 'F6') {
        event.preventDefault();
        setShowIncomingPanel(false);
        setShowDineInPanel(false);
        setShowFindPayPanel(false);
        return;
      }

      if (event.key === 'F7') {
        event.preventDefault();
        setShowIncomingPanel(true);
        setShowDineInPanel(false);
        setShowFindPayPanel(false);
        return;
      }

      if (event.key === 'F8') {
        event.preventDefault();
        setShowIncomingPanel(false);
        setShowDineInPanel(true);
        setShowFindPayPanel(false);
        return;
      }

    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [categories, selectedCategory, cart, paymentMethod, handleShowReceipt, openProductSearch, reprintLastSaleReceipt, savedAccountButtonDisabled, handleSavedAccountButton, showNewProduct]);

  const nextReservationTime = todayReservations[0]?.reservation_time?.slice(0, 5) || null;
  const compactPOSLayout = true;
  const heldAccountsPortalTarget = getOverlayTarget();

  if (loading) {
    return <NavigationPending />;
  }

  return (
    <div ref={posRootRef} className={`pos-premium ${
      isFullscreen
        ? 'fixed inset-0 z-[9999] h-[100dvh] w-screen p-0 m-0 overflow-hidden flex flex-col bg-[#020617]'
        : compactPOSLayout
          ? 'h-[100dvh] max-h-[100dvh] w-full overflow-hidden bg-[#020617]'
          : 'min-h-[100dvh]'
    } text-white flex flex-col`}>
      {cartAuthRequired && <div role="alert" className="shrink-0 bg-amber-950 px-3 py-2 text-sm text-amber-100">Confirma tu PIN para sincronizar el carrito. Tu cuenta se conserva en este equipo. <a className="font-bold underline" href={`/${tenantSlug || tenantId}/acceso/login/cajero`}>Confirmar PIN</a></div>}
      {/* Compact Header - Logo and Controls - TPV Header with Eccofood Brand */}
      {isFullscreen && !compactPOSLayout && (
        <div className="pos-panel border-x-0 border-t-0 px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-4">
            <div className="rounded-xl border border-cyan-300/25 bg-cyan-300/10 p-2.5 shadow-lg shadow-cyan-900/20">
              <DollarSign className="w-6 h-6 text-cyan-100" />
            </div>
            <div className="min-w-0">
              <p className="text-cyan-100/55 text-xs font-black uppercase">Punto de venta</p>
              <h1 className="truncate text-white font-black text-lg">{restaurantName}</h1>
            </div>
          </div>
          <div className="relative hidden min-w-[280px] max-w-xl flex-1 xl:block">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-cyan-100/45 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="Buscar producto... (/ o F2)"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full rounded-xl py-3 pl-12 pr-4 text-sm font-bold text-white outline-none transition-all"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => syncOfflineSales(true)}
              disabled={syncingOffline}
              className={`pos-action-ghost ${!isOnline ? 'border-amber-300/45 bg-amber-300/12 text-amber-100' : offlinePendingCount > 0 ? 'border-emerald-300/45 bg-emerald-300/12 text-emerald-100' : ''} disabled:opacity-75`}
              title={syncStatusTitle}
              aria-label={!isOnline ? 'Reintentar conexion' : 'Sincronizar ventas'}
            >
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  isOnline
                    ? 'bg-[#39ff88] shadow-[0_0_8px_#39ff88,0_0_18px_rgba(57,255,136,0.72)]'
                    : 'animate-pulse bg-[#ff174d] shadow-[0_0_8px_#ff174d,0_0_18px_rgba(255,23,77,0.72)]'
                }`}
              />
              <span className="hidden sm:inline">{syncStatusLabel}</span>
              {offlinePendingCount > 0 && (
                <span className="rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                  {offlinePendingCount}
                </span>
              )}
            </button>
            {todayReservations.length > 0 && (
              <div
                className="pos-action-ghost border-amber-300/55 bg-amber-300/14 text-amber-100 shadow-[0_0_18px_rgba(251,191,36,0.22)]"
                title="Reservas de hoy"
              >
                <CalendarDays className="w-5 h-5" />
                <span className="hidden sm:inline">
                  {todayReservations.length} reserva{todayReservations.length > 1 ? 's' : ''}
                </span>
                <span className="rounded-full bg-amber-300 px-1.5 py-0.5 text-[10px] font-black text-slate-950 sm:hidden">
                  {todayReservations.length}
                </span>
              </div>
            )}
            <button
              type="button"
              onClick={() => {
                void handleInstallPOS();
              }}
              className="pos-action-ghost border-emerald-300/45 bg-emerald-300/12 text-emerald-50"
              title="Instalar el TPV en el escritorio de este ordenador"
            >
              <Download className="w-5 h-5" />
              <span className="hidden sm:inline">Instalar</span>
            </button>
            <button
              onClick={openCashBillPaymentModal}
              className="pos-action-ghost border-sky-300/45 bg-sky-300/12 text-sky-50"
              title="Pagar factura y registrar salida de caja"
            >
              <ReceiptText className="w-5 h-5" />
              <span className="hidden sm:inline">Factura</span>
            </button>
            <button
              onClick={async () => {
                try {
                  await openCashDrawer(tenantId);
                  setToast({ message: 'Cajon abierto', type: 'success' });
                } catch (error) {
                  setToast({
                    message: `No se pudo abrir el cajon: ${error instanceof Error ? error.message : 'Error desconocido'}`,
                    type: 'error',
                  });
                }
              }}
              className="pos-action-ghost"
              title="Abrir cajon de dinero"
            >
              <Archive className="w-5 h-5" />
              <span className="hidden sm:inline">Cajon</span>
            </button>
            <button
              onClick={handleOpenCashClosing}
              disabled={closingLoading}
              className="pos-action-danger disabled:cursor-not-allowed disabled:opacity-50"
              title="Ver corte de caja hasta ahora"
            >
              <Calculator className="w-5 h-5" />
              <span className="hidden sm:inline">Corte</span>
            </button>
            <button
              onClick={toggleFullscreen}
              className="pos-action-ghost"
              title={isFullscreen ? 'Salir de pantalla completa (ESC)' : 'Pantalla completa'}
            >
              {isFullscreen ? <Minimize2 className="w-5 h-5" /> : <Maximize2 className="w-5 h-5" />}
              <span className="hidden sm:inline">{isFullscreen ? 'Salir' : 'Fullscreen'}</span>
            </button>
          </div>
        </div>
      )}

      {!isFullscreen && !compactPOSLayout && (
        <div className="pos-topbar shrink-0 px-4 py-4">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-cyan-300/25 bg-cyan-300/10 shadow-lg shadow-cyan-950/20">
                <DollarSign className="size-6 text-cyan-100" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-black uppercase text-cyan-100/55">Punto de venta</p>
                <h1 className="truncate text-xl font-black tracking-tight text-white">{restaurantName}</h1>
              </div>
              <button
                type="button"
                onClick={() => {
                  void handleInstallPOS();
                }}
                className="hidden shrink-0 items-center gap-2 rounded-xl border border-emerald-300/35 bg-emerald-300/12 px-3 py-2 text-xs font-black text-emerald-50 transition hover:bg-emerald-300/18 md:inline-flex"
                title="Instalar el TPV en el escritorio de este ordenador"
              >
                <Download className="h-4 w-4" />
                Instalar
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:min-w-[600px]">
              <div className="pos-kpi">
                <span>Reservas hoy</span>
                <strong>{todayReservations.length}</strong>
                {nextReservationTime && (
                  <small className="mt-0.5 truncate text-[10px] font-black uppercase text-[#D4AF37]">
                    Prox. {nextReservationTime}
                  </small>
                )}
              </div>
              <div className="pos-kpi">
                <span>Domicilio</span>
                <strong>{incomingOrders.length}</strong>
              </div>
              <div className="pos-kpi">
                <span>Total</span>
                <strong>{formatPriceWithCurrency(total, currencyInfo.code, currencyInfo.locale)}</strong>
              </div>
              <div>
                <div className={`pos-kpi h-full ${showHeldAccountsPanel ? 'border-cyan-300/50 bg-cyan-400/12' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (cart.length > 0) {
                          handleHoldCurrentAccount();
                        } else {
                          setShowHeldAccountsPanel((value) => !value);
                        }
                      }}
                      disabled={
                        cart.length > 0
                          ? processingPayment || !!loadedOrderId || billingOrderIds.length > 0
                          : heldAccounts.length === 0
                      }
                      className="min-w-0 flex-1 text-left disabled:cursor-not-allowed disabled:opacity-45"
                      title="Guardar la cuenta actual y liberar el TPV"
                    >
                      <span>En espera</span>
                      <strong>{heldAccounts.length}</strong>
                      <small className="block truncate text-[10px] font-black uppercase text-cyan-100/60">
                        {cart.length > 0 ? 'Guardar actual' : heldAccounts.length > 0 ? 'Ver guardadas' : 'Sin cuentas'}
                      </small>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowHeldAccountsPanel((value) => !value)}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-cyan-300/25 bg-cyan-300/10 text-cyan-100 transition hover:bg-cyan-300/18"
                      aria-label="Ver cuentas en espera"
                      title="Ver cuentas en espera"
                    >
                      <Clock className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {showHeldAccountsPanel && heldAccountsPortalTarget ? createPortal(
        <div
          className="fixed inset-0 flex items-center justify-center bg-black/60 px-4 py-6 backdrop-blur-sm"
          style={{ zIndex: 2147483647 }}
          onClick={() => setShowHeldAccountsPanel(false)}
        >
          <div
            className="flex max-h-[82dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-cyan-300/30 bg-slate-950/96 shadow-2xl shadow-black/55"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
              <div className="min-w-0">
                <p className="text-xs font-black uppercase text-cyan-100/55">En espera</p>
                <h2 className="truncate text-lg font-black text-white">
                  {heldAccounts.length} cuenta{heldAccounts.length === 1 ? '' : 's'} guardada{heldAccounts.length === 1 ? '' : 's'}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowHeldAccountsPanel(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/10 text-slate-200 transition hover:bg-white/16 hover:text-white"
                aria-label="Cerrar cuentas en espera"
                title="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 overflow-y-auto p-3">
              <button
                type="button"
                onClick={handleHoldCurrentAccount}
                disabled={cart.length === 0 || processingPayment || !!loadedOrderId || billingOrderIds.length > 0}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-cyan-300/30 bg-cyan-400/14 px-3 py-2.5 text-xs font-black text-cyan-100 transition hover:bg-cyan-400/22 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Archive className="h-3.5 w-3.5" />
                Guardar cuenta actual
              </button>

              {heldAccounts.length === 0 ? (
                <div className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-6 text-center text-sm font-bold text-slate-400">
                  Sin cuentas guardadas
                </div>
              ) : (
                <div className="space-y-2">
                  {heldAccounts.map((account) => {
                    const itemCount = getHeldAccountItemCount(account);
                    const previewItems = account.items.slice(0, 6);
                    const hiddenItems = Math.max(0, account.items.length - previewItems.length);
                    return (
                      <div key={account.id} className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-3">
                        <div className="flex items-start gap-2">
                          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-cyan-200" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-black text-white">
                              {account.label} - {itemCount} prod.
                            </p>
                            <p className="truncate text-xs font-bold text-slate-400">
                              {formatHeldAccountTime(account.createdAt, currencyInfo.locale)} - {formatPriceWithCurrency(account.total, currencyInfo.code, currencyInfo.locale)}
                            </p>
                          </div>
                        </div>
                        <div className="mt-3 rounded-lg border border-white/10 bg-slate-950/35 p-2">
                          <p className="mb-1.5 text-[10px] font-black uppercase text-cyan-100/45">Productos</p>
                          {previewItems.length === 0 ? (
                            <p className="text-xs font-bold text-slate-500">Sin productos</p>
                          ) : (
                            <div className="space-y-1">
                              {previewItems.map((item, index) => (
                                <div
                                  key={`${account.id}-${item.menu_item_id}-${index}`}
                                  className="flex items-start justify-between gap-2 text-xs"
                                >
                                  <span className="min-w-0 flex-1 font-bold text-slate-200">
                                    <span className="text-cyan-200">{item.quantity}x</span>{' '}
                                    <span className="break-words">{item.name}</span>
                                  </span>
                                  <span className="shrink-0 font-black text-emerald-200">
                                    {formatPriceWithCurrency(item.price * item.quantity, currencyInfo.code, currencyInfo.locale)}
                                  </span>
                                </div>
                              ))}
                              {hiddenItems > 0 && (
                                <p className="pt-1 text-[11px] font-black text-cyan-100/55">
                                  +{hiddenItems} producto{hiddenItems === 1 ? '' : 's'} mas
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
                          <button
                            type="button"
                            onClick={() => handleResumeHeldAccount(account.id)}
                            disabled={cart.length > 0 || processingPayment || !!loadedOrderId || billingOrderIds.length > 0}
                            className="rounded-lg bg-emerald-400/16 px-3 py-2 text-sm font-black text-emerald-100 transition hover:bg-emerald-400/24 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            Recuperar
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteHeldAccount(account.id)}
                            className="flex h-10 w-10 items-center justify-center rounded-lg border border-red-400/30 bg-red-500/12 text-red-200 transition hover:bg-red-500/22 hover:text-white"
                            aria-label="Eliminar cuenta en espera"
                            title="Eliminar cuenta en espera"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>,
        heldAccountsPortalTarget
      ) : null}

      {pendingCashClosingStats && (
        <div className="shrink-0 border-y border-amber-300/25 bg-amber-400/12 px-4 py-3 text-amber-50">
          <div className="mx-auto flex max-w-7xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-black">Caja pendiente por cerrar</p>
              <p className="mt-0.5 text-xs font-semibold text-amber-100/75">
                Hay {pendingCashClosingStats.transactionCount} venta{pendingCashClosingStats.transactionCount === 1 ? '' : 's'} pagada{pendingCashClosingStats.transactionCount === 1 ? '' : 's'} sin cierre desde un periodo anterior. Total: {formatPriceWithCurrency(pendingCashClosingStats.totalSales, currencyInfo.code, currencyInfo.locale)}.
              </p>
            </div>
            <button
              onClick={handleOpenPendingCashClosing}
              disabled={closingLoading}
              className="rounded-xl border border-amber-200/35 bg-amber-200 px-4 py-2 text-sm font-black text-slate-950 shadow-lg shadow-black/15 transition hover:bg-amber-100 disabled:opacity-60"
            >
              Cerrar pendiente
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 flex min-h-0 flex-col overflow-y-auto lg:overflow-hidden lg:flex-row gap-0">
        {/* Menu Section */}
        <div className={`${compactPOSLayout ? 'min-h-[320px] flex-1 lg:min-h-0' : 'min-h-[44dvh] max-h-[58dvh] lg:min-h-0 lg:max-h-none lg:flex-1'} min-w-0 flex flex-col overflow-hidden`}>
          {/* Search and Controls - Sticky Header */}
          <div className={`pos-panel pos-command-bar border-x-0 border-t-0 flex flex-wrap gap-1.5 items-center sticky top-0 z-[90] ${compactPOSLayout ? 'px-3 py-2' : 'p-3 sm:p-4 lg:flex-nowrap'}`}>
            {(productSearchOpen || searchQuery) ? (
              <div className={`relative min-w-[180px] ${compactPOSLayout ? 'flex-[1_1_240px]' : 'flex-[1_1_260px]'}`}>
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-cyan-100/45 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder="Buscar producto..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setSearchQuery('');
                      setProductSearchOpen(false);
                    }
                  }}
                  onBlur={() => {
                    if (!searchQuery.trim()) setProductSearchOpen(false);
                  }}
                  className="w-full rounded-xl py-2.5 pl-10 pr-10 text-sm font-bold text-white outline-none transition-all"
                />
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setSearchQuery('');
                    setProductSearchOpen(false);
                  }}
                  className="absolute right-2 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-lg text-cyan-100/65 transition hover:bg-white/10 hover:text-white"
                  title="Cerrar busqueda"
                  aria-label="Cerrar busqueda de producto"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <div ref={quickActionsRef} className="relative">
                <button
                  type="button"
                  onClick={() => setQuickActionsOpen((value) => !value)}
                  className={`pos-action-ghost ${registerInPreviousPeriod ? 'border-amber-300/45 bg-amber-300/12 text-amber-50' : quickActionsOpen ? 'border-cyan-300/45 bg-cyan-300/12 text-cyan-50' : ''}`}
                  title={registerInPreviousPeriod ? `Venta del día anterior activa: ${previousSaleDateLabel}` : 'Acciones rapidas'}
                  aria-label={registerInPreviousPeriod ? `Acciones rapidas. Venta del día anterior activa: ${previousSaleDateLabel}` : 'Acciones rapidas'}
                  aria-expanded={quickActionsOpen}
                >
                  <Plus className="w-5 h-5" />
                  <span className="hidden xl:inline">Más</span>
                  {registerInPreviousPeriod && <span className="rounded-full bg-amber-300 px-1.5 py-0.5 text-[10px] font-black text-slate-950">Ayer</span>}
                </button>
                {quickActionsOpen && (
                  <div className="absolute left-0 top-[calc(100%+0.35rem)] z-[120] w-[min(280px,calc(100vw-1rem))] max-h-[65vh] overflow-y-auto rounded-xl border border-cyan-200/25 bg-slate-950/98 p-1.5 text-xs text-white shadow-2xl shadow-black/55 backdrop-blur-xl [scrollbar-width:thin]">
                    <button
                      type="button"
                      onClick={openProductSearch}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black text-cyan-50 transition hover:bg-white/10"
                    >
                      <Search className="h-4 w-4" />
                      Buscar producto
                    </button>
                    <button type="button" onClick={() => { setQuickActionsOpen(false); setShowNewProduct(true); }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black text-emerald-100 transition hover:bg-white/10">
                      <Plus className="h-4 w-4" />Nuevo producto
                    </button>
                    <button
                      type="button"
                      aria-pressed={registerInPreviousPeriod}
                      aria-label={`Venta del día anterior ${previousSaleDateLabel}`}
                      disabled={processingPayment || !canRegisterInPreviousPeriod || (!isOnline && !registerInPreviousPeriod)}
                      onClick={() => {
                        setSaleDateClock(Date.now());
                        setSelectedPreviousSaleDate(getPreviousPOSSaleDate(restaurantTimeZone).dateKey);
                        setRegisterInPreviousPeriod((current) => !current);
                        setQuickActionsOpen(false);
                      }}
                      className={`my-1 flex min-h-11 w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${registerInPreviousPeriod ? 'border-amber-300/45 bg-amber-300/12 text-amber-50' : 'border-white/10 text-cyan-50 hover:bg-white/10'}`}
                    >
                      <CalendarDays className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block font-black">Venta del día anterior</span>
                        <span className="block text-[11px] font-semibold opacity-75">
                          {!previousSaleDate ? 'No se pudo comprobar la zona horaria del restaurante' : !canRegisterInPreviousPeriod ? 'Solo ventas nuevas, sin mesa ni recibo cargado' : registerInPreviousPeriod ? `Activa: ${previousSaleDateLabel}. Toca para volver a hoy.` : !isOnline ? 'Necesita conexión para cambiar la fecha' : previousSaleDateLabel}
                        </span>
                      </span>
                      {registerInPreviousPeriod && <Check className="h-4 w-4 shrink-0" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setQuickActionsOpen(false);
                        void activateWakeLock();
                      }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black transition hover:bg-white/10 ${
                        wakeLockActive ? 'text-emerald-100' : 'text-amber-100'
                      }`}
                    >
                      <Lock className="h-4 w-4" />
                      {wakeLockActive ? 'Pantalla activa' : 'Bloquear pantalla'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setQuickActionsOpen(false);
                        void handleInstallPOS();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black text-cyan-50 transition hover:bg-white/10"
                    >
                      <Download className="h-4 w-4" />
                      Instalar TPV
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setQuickActionsOpen(false);
                        openExternalBillPaymentModal();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black text-emerald-100 transition hover:bg-white/10"
                      title="Registrar factura pagada por aparte"
                    >
                      <ReceiptText className="h-4 w-4" />
                      Pago por aparte
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProductOrderUnlocked((current) => !current);
                        setDraggedProductId(null);
                        setDragOverProductId(null);
                        setQuickActionsOpen(false);
                      }}
                      disabled={savingProductOrder}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-black transition hover:bg-white/10 disabled:opacity-60 ${
                        productOrderUnlocked ? 'text-amber-100' : 'text-cyan-50'
                      }`}
                    >
                      {productOrderUnlocked ? <Unlock className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
                      {savingProductOrder ? 'Guardando orden' : productOrderUnlocked ? 'Bloquear mover productos' : 'Mover productos'}
                    </button>
                    <div className="mt-1 rounded-lg border border-white/10 bg-white/[0.04] p-1.5">
                      <div className="mb-1 flex items-center gap-2 text-[10px] font-black uppercase text-slate-400">
                        <DollarSign className="h-3.5 w-3.5" />
                        Descuento
                      </div>
                      <div className="flex gap-1">
                        <input
                          type="text"
                          placeholder="Codigo"
                          value={discountCode}
                          onChange={(e) => setDiscountCode(e.target.value.toUpperCase())}
                          className="min-w-0 flex-1 rounded-lg px-2 py-1.5 text-xs font-bold text-white outline-none"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            await applyDiscountCode();
                            setQuickActionsOpen(false);
                          }}
                          className="shrink-0 rounded-lg border border-emerald-400/30 bg-emerald-500/18 px-2.5 py-1.5 text-xs font-black text-emerald-100 transition hover:bg-emerald-500/26"
                        >
                          Aplicar
                        </button>
                      </div>
                      {discount > 0 && (
                        <div className="mt-1 flex items-center justify-between rounded-lg bg-emerald-400/10 px-2 py-1 text-emerald-100">
                          <span>Activo</span>
                          <span className="font-black">-{formatPriceWithCurrency(discount, currencyInfo.code, currencyInfo.locale)}</span>
                        </div>
                      )}
                    </div>
                    <div className="mt-1 flex items-center rounded-lg border border-[#D4AF37]/30 bg-[#D4AF37]/12">
                      <button
                        type="button"
                        onClick={() => {
                          setQuickActionsOpen(false);
                          setShowTipKeyboard(true);
                        }}
                        className="min-w-0 flex-1 px-2.5 py-1.5 text-left transition hover:text-white"
                      >
                        <span className="block text-[9px] font-black uppercase leading-tight text-slate-400">Propina</span>
                        <span className="block truncate text-sm font-black text-[#D4AF37]">
                          {tip > 0 ? formatPriceWithCurrency(tip, currencyInfo.code, currencyInfo.locale) : '+ Agregar'}
                        </span>
                      </button>
                      {tip > 0 && (
                        <button
                          type="button"
                          onClick={() => setTip(0)}
                          className="grid h-9 w-9 shrink-0 place-items-center text-slate-400 transition hover:text-red-300"
                          aria-label="Quitar propina"
                          title="Quitar propina"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            <button
              onClick={addManualItem}
              className="pos-action"
              title="Agregar articulo manual con valor libre"
            >
              <PencilLine className="w-5 h-5" />
              <span className="hidden sm:inline">Manual</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void handleInstallPOS();
              }}
              className="pos-action-ghost border-emerald-300/50 bg-emerald-300/14 text-emerald-50 shadow-[0_0_18px_rgba(110,231,183,0.18)]"
              title="Instalar el TPV en el escritorio de este ordenador"
            >
              <Download className="w-5 h-5" />
              <span>Instalar</span>
            </button>
            {compactPOSLayout && (
              <>
                <button
                  onClick={() => syncOfflineSales(true)}
                  disabled={syncingOffline}
                  className={`pos-action-ghost ${!isOnline ? 'border-amber-300/45 bg-amber-300/12 text-amber-100' : offlinePendingCount > 0 ? 'border-emerald-300/45 bg-emerald-300/12 text-emerald-100' : ''} disabled:opacity-75`}
                  title={syncStatusTitle}
                  aria-label={!isOnline ? 'Reintentar conexion' : 'Sincronizar ventas'}
                >
                  <span
                    className={`h-2.5 w-2.5 rounded-full ${
                      isOnline
                        ? 'bg-[#39ff88] shadow-[0_0_8px_#39ff88,0_0_18px_rgba(57,255,136,0.72)]'
                        : 'animate-pulse bg-[#ff174d] shadow-[0_0_8px_#ff174d,0_0_18px_rgba(255,23,77,0.72)]'
                    }`}
                  />
                  <span className="hidden xl:inline">{syncStatusLabel}</span>
                  {offlinePendingCount > 0 && (
                    <span className="rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                      {offlinePendingCount}
                    </span>
                  )}
                </button>
                {todayReservations.length > 0 && (
                  <div
                    className="pos-action-ghost border-amber-300/55 bg-amber-300/14 text-amber-100 shadow-[0_0_18px_rgba(251,191,36,0.22)]"
                    title="Reservas de hoy"
                  >
                    <CalendarDays className="w-5 h-5" />
                    <span className="hidden xl:inline">
                      {todayReservations.length} reserva{todayReservations.length > 1 ? 's' : ''}
                    </span>
                    <span className="rounded-full bg-amber-300 px-1.5 py-0.5 text-[10px] font-black text-slate-950 xl:hidden">
                      {todayReservations.length}
                    </span>
                  </div>
                )}
                <button
                  onClick={openCashBillPaymentModal}
                  className="pos-action-ghost border-sky-300/45 bg-sky-300/12 text-sky-50"
                  title="Pagar factura y registrar salida de caja"
                >
                  <ReceiptText className="w-5 h-5" />
                  <span className="hidden xl:inline">Factura</span>
                </button>
                <button
                  onClick={async () => {
                    try {
                      await openCashDrawer(tenantId);
                      setToast({ message: 'Cajon abierto', type: 'success' });
                    } catch (error) {
                      setToast({
                        message: `No se pudo abrir el cajon: ${error instanceof Error ? error.message : 'Error desconocido'}`,
                        type: 'error',
                      });
                    }
                  }}
                  className="pos-action-ghost"
                  title="Abrir cajon de dinero"
                >
                  <Archive className="w-5 h-5" />
                  <span className="hidden xl:inline">Cajon</span>
                </button>
                <button
                  onClick={handleOpenCashClosing}
                  disabled={closingLoading}
                  className="pos-action-danger disabled:cursor-not-allowed disabled:opacity-50"
                  title="Ver corte de caja hasta ahora"
                >
                  <Calculator className="w-5 h-5" />
                  <span className="hidden xl:inline">Corte</span>
                </button>
                <button
                  onClick={toggleFullscreen}
                  className="pos-action-ghost"
                  title={isFullscreen ? 'Salir de pantalla completa (ESC)' : 'Pantalla completa'}
                >
                  {isFullscreen ? <Minimize2 className="w-5 h-5" /> : <Maximize2 className="w-5 h-5" />}
                  <span className="hidden xl:inline">{isFullscreen ? 'Salir' : 'Completa'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleSavedAccountButton}
                  disabled={savedAccountButtonDisabled}
                  className={`pos-action-ghost disabled:cursor-not-allowed disabled:opacity-45 ${
                    showHeldAccountsPanel || heldAccounts.length > 0 || cart.length > 0
                      ? 'border-cyan-300/45 bg-cyan-300/12 text-cyan-50'
                      : ''
                  }`}
                  title={cart.length > 0 ? 'Guardar la cuenta actual (Ctrl+G)' : 'Recuperar cuentas guardadas (Ctrl+G)'}
                  aria-keyshortcuts="Control+G"
                >
                  <Archive className="w-5 h-5" />
                  <span className="hidden xl:inline">Guardar</span>
                  {heldAccounts.length > 0 && (
                    <span className="rounded-full bg-cyan-300 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                      {heldAccounts.length}
                    </span>
                  )}
                </button>
              </>
            )}
            {!isFullscreen && !compactPOSLayout && (
              <>
                <button
                  onClick={() => syncOfflineSales(true)}
                  disabled={syncingOffline}
                  className={`pos-action-ghost ${!isOnline ? 'border-amber-300/45 bg-amber-300/12 text-amber-100' : offlinePendingCount > 0 ? 'border-emerald-300/45 bg-emerald-300/12 text-emerald-100' : ''} disabled:opacity-75`}
                  title={syncStatusTitle}
                  aria-label={!isOnline ? 'Reintentar conexion' : 'Sincronizar ventas'}
                >
                  <span
                    className={`h-2.5 w-2.5 rounded-full ${
                      isOnline
                        ? 'bg-[#39ff88] shadow-[0_0_8px_#39ff88,0_0_18px_rgba(57,255,136,0.72)]'
                        : 'animate-pulse bg-[#ff174d] shadow-[0_0_8px_#ff174d,0_0_18px_rgba(255,23,77,0.72)]'
                    }`}
                  />
                  <span className="hidden sm:inline">
                    {syncStatusLabel}
                  </span>
                  {offlinePendingCount > 0 && (
                    <span className="rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                      {offlinePendingCount}
                    </span>
                  )}
                </button>
                <button
                  onClick={async () => {
                    try {
                      const sessionId = getCartSessionId();
                      const response = await fetch('/api/pos/cart/display', { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tenantId,sessionId}),signal:AbortSignal.timeout(8000) });
                      const result = await response.json();
                      if (!response.ok || !result.token) throw new Error(result.error || 'No se pudo vincular la pantalla');
                      window.location.href = `/${tenantSlug || tenantId}/pos-display?tid=${tenantId}&sid=${encodeURIComponent(sessionId)}&country=${country}#access=${encodeURIComponent(result.token)}`;
                    } catch { setToast({type:'error',message:'No se pudo vincular la pantalla. Comprueba la conexión y vuelve a intentarlo.'}); }
                  }}
                  className="pos-action-ghost"
                  title="Abrir pantalla de cliente"
                >
                  <Monitor className="w-5 h-5" />
                  <span className="hidden sm:inline">Cliente</span>
                </button>
                <button
                  onClick={openCashBillPaymentModal}
                  className="pos-action-ghost border-sky-300/45 bg-sky-300/12 text-sky-50"
                  title="Pagar factura y registrar salida de caja"
                >
                  <ReceiptText className="w-5 h-5" />
                  <span className="hidden sm:inline">Factura</span>
                </button>
                <button
                  onClick={async () => {
                    try {
                      await openCashDrawer(tenantId);
                      setToast({ message: 'Cajon abierto', type: 'success' });
                    } catch (error) {
                      setToast({
                        message: `No se pudo abrir el cajon: ${error instanceof Error ? error.message : 'Error desconocido'}`,
                        type: 'error',
                      });
                    }
                  }}
                  className="pos-action-ghost"
                  title="Abrir cajón de dinero"
                >
                  <Archive className="w-5 h-5" />
                  <span className="hidden sm:inline">Cajón</span>
                </button>
                <button
                  onClick={handleOpenCashClosing}
                  disabled={closingLoading}
                  className="pos-action-danger disabled:opacity-50 disabled:cursor-not-allowed"
                  title="Ver corte de caja hasta ahora"
                >
                  <Calculator className="w-5 h-5" />
                  <span className="hidden sm:inline">Corte</span>
                </button>
                <button
                  onClick={toggleFullscreen}
                  className="pos-action"
                  title="Pantalla completa"
                >
                  <Maximize2 className="w-5 h-5" />
                  <span className="hidden sm:inline">Completa</span>
                </button>
              </>
            )}
          </div>

          {/* Categories - Sticky */}
          <div className={`sticky z-10 flex flex-wrap content-start items-center gap-2 border-b border-white/10 bg-black/24 pb-2 backdrop-blur-xl ${compactPOSLayout ? 'px-4 py-3' : 'px-4 py-2.5'}`}>
            {productOrderUnlocked && (
              <span className="shrink-0 rounded-full border border-amber-200 bg-amber-300 px-3 py-2 text-xs font-black uppercase tracking-[0.08em] text-slate-950 shadow-lg shadow-amber-950/20">
                {savingProductOrder ? 'Guardando orden' : searchQuery.trim() ? 'Limpia busqueda para mover' : 'Mover activo'}
              </span>
            )}
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setSelectedCategory(cat.id)}
                aria-pressed={selectedCategory === cat.id}
                title="Alt + flechas cambia categorias"
                className={`pos-chip shrink-0 whitespace-nowrap px-4 py-2 transition-all duration-200 ${
                  selectedCategory === cat.id
                    ? 'border-cyan-200 bg-cyan-300 text-slate-950 ring-2 ring-cyan-100/80 shadow-lg shadow-cyan-900/30'
                    : 'text-slate-300 hover:border-cyan-300/35 hover:text-white'
                }`}
              >
                {selectedCategory === cat.id && <Check className="mr-1.5 inline h-3.5 w-3.5 align-[-2px]" />}
                {cat.name}
              </button>
            ))}
          </div>

          {/* Menu Grid */}
          <POSProductGrid compact={compactPOSLayout} className={`flex-1 min-h-0 overflow-y-scroll overscroll-contain pr-1 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:rgba(103,232,249,0.55)_rgba(15,23,42,0.45)] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-cyan-300/45 [&::-webkit-scrollbar-track]:bg-white/5 ${compactPOSLayout ? 'px-3 py-2' : 'p-3 sm:p-4'}`}>
              {filteredMenu.map((item) => {
                const qty = cartQuantityMap.get(item.id);
                const unavailable = item.available === false;
                const hasProductImage = !hidePOSProductImages && Boolean(item.image_url);
                return (
                  <button
                    key={item.id}
                    type="button"
                    draggable={canReorderProducts}
                    onDragStart={(event) => {
                      if (!canReorderProducts) return;
                      setDraggedProductId(item.id);
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', item.id);
                    }}
                    onDragEnter={(event) => {
                      if (!canReorderProducts) return;
                      event.preventDefault();
                      setDragOverProductId(item.id);
                    }}
                    onDragOver={(event) => {
                      if (!canReorderProducts) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                    }}
                    onDragEnd={() => {
                      setDraggedProductId(null);
                      setDragOverProductId(null);
                    }}
                    onDrop={(event) => {
                      if (!canReorderProducts) return;
                      event.preventDefault();
                      handleProductDrop(item.id);
                    }}
                    onClick={() => {
                      if (productOrderUnlocked) {
                        setToast({
                          message: canReorderProducts ? 'Arrastra el producto para moverlo' : 'Limpia la busqueda para mover productos',
                          type: 'error',
                        });
                        return;
                      }
                      addToCart(item);
                    }}
                    title={
                      canReorderProducts
                        ? `Mover ${item.name}`
                        : unavailable
                          ? `${item.name} no disponible`
                          : `Agregar ${item.name}`
                    }
                    className={`${hasProductImage ? 'pos-card pos-product-card-with-image' : 'pos-product-card-no-image'} group relative min-h-[126px] overflow-hidden rounded-lg p-0 text-left transition-all duration-200 active:scale-95 ${
                      qty
                        ? 'border-2 border-cyan-300/70 bg-cyan-300/14 shadow-lg shadow-cyan-900/30'
                        : ''
                    } ${unavailable ? 'opacity-55 grayscale hover:scale-100 active:scale-100' : ''} ${
                      canReorderProducts ? 'cursor-grab active:cursor-grabbing' : ''
                    } ${
                      draggedProductId === item.id ? 'opacity-45 ring-2 ring-amber-200' : ''
                    } ${
                      dragOverProductId === item.id && draggedProductId !== item.id ? 'ring-4 ring-amber-300 ring-offset-2 ring-offset-slate-950' : ''
                    }`}
                  >
                    {canReorderProducts && (
                      <span className="absolute right-1.5 top-1.5 z-20 grid h-7 w-7 place-items-center rounded-full border border-black bg-white text-slate-950 shadow-md">
                        <GripVertical className="h-4 w-4" />
                      </span>
                    )}
                    {hasProductImage ? (
                      <img
                        src={item.image_url}
                        alt={item.name}
                        className="absolute inset-0 h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                      />
                    ) : (
                      <div className="absolute inset-0 bg-gradient-to-br from-slate-800 via-slate-900 to-slate-950" />
                    )}
                    <div className={hasProductImage ? 'absolute inset-0 bg-gradient-to-b from-black/72 via-black/14 to-black/76' : 'absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(34,211,238,0.16),transparent_46%)]'} />
                    {unavailable && (
                      <span className="absolute bottom-2 right-2 z-20 rounded-full bg-red-500 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-white shadow-md">
                        No disponible
                      </span>
                    )}
                    {qty && (
                      <span className="absolute top-1.5 right-1.5 bg-cyan-400 text-slate-950 text-xs font-black w-5 h-5 rounded-full flex items-center justify-center z-10 shadow-md ring-2 ring-slate-950">
                        {qty}
                      </span>
                    )}
                    <p className={`relative z-10 mx-2.5 mt-auto mb-1 text-sm font-black leading-tight transition-colors ${hasProductImage ? 'pos-product-card-name-on-image' : 'pos-product-card-name'}`}>
                      <span className="pos-product-card-label">{item.name}</span>
                    </p>
                    <p className={`relative z-10 mx-2.5 mb-2 shrink-0 text-sm font-black ${hasProductImage ? 'pos-product-card-price-on-image' : 'pos-product-card-price'}`}>
                      {formatPriceWithCurrency(item.price, currencyInfo.code, currencyInfo.locale)}
                    </p>
                  </button>
                );
              })}
          </POSProductGrid>

          {/* Tables Bottom Strip */}
          {allTables.length > 0 && (
            <div className="pos-panel border-x-0 border-b-0 px-3 py-2 shrink-0 bg-white/95">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-slate-800 text-xs font-black uppercase">Mesas</p>
                {previousTableOrders.length > 0 && (
                  <button type="button" className="rounded-lg border border-amber-400/50 bg-amber-400/15 px-2 py-1 text-xs font-bold text-amber-700"
                    onClick={() => { setShowDineInPanel(true); setShowIncomingPanel(false); setShowFindPayPanel(false); setMesasView('previous'); }}>
                    Cuentas anteriores ({previousTableOrders.length})
                  </button>
                )}
              </div>
              <div className="flex gap-2 overflow-x-auto scrollbar-none pb-1">
                {allTables.map(table => {
                  const group = tableGroups.find(g => g.tableNumber === table.table_number);
                  const minutes = group
                    ? Math.floor((Date.now() - new Date(group.oldestOrder.created_at).getTime()) / 60000)
                    : 0;
                  const isSelected = selectedTableNumber === table.table_number && !loadedPreviousTableOrder;
                  return (
                    <button
                      key={table.id}
                      disabled={sendingToTable || tableCartSaving || processingPayment}
                      onClick={() => {
                        handleTableShortcutClick(table.id, table.table_number, group?.orders);
                      }}
                      className={`shrink-0 flex flex-col items-center justify-center rounded-xl px-3 py-2 min-w-[58px] border-2 shadow-[0_8px_18px_rgba(15,23,42,0.10)] transition-all duration-200 active:scale-95 ${
                        isSelected
                          ? 'border-cyan-300 bg-slate-950 text-white ring-4 ring-cyan-300/45 shadow-[0_0_0_2px_rgba(15,23,42,1),0_14px_28px_rgba(34,211,238,0.28)]'
                          : group
                            ? `${getUrgencyBorder(minutes)} bg-white hover:bg-orange-50`
                            : 'border-slate-300 bg-white hover:border-orange-300 hover:bg-orange-50'
                      }`}
                    >
                      <span className={`font-black text-sm leading-tight ${isSelected ? 'text-white' : group ? 'text-slate-950' : 'text-slate-700'}`}>
                        {table.table_number}
                      </span>
                      {group ? (
                        <>
                          <span className={`text-xs font-black ${isSelected ? 'text-cyan-200' : 'text-slate-600'}`}>
                            {isSelected ? 'ACTIVA' : `${minutes}m`}
                          </span>
                          <span className={`text-xs font-bold tabular-nums leading-tight ${isSelected ? 'text-emerald-300' : 'text-emerald-700'}`}>
                            {formatPriceWithCurrency(group.totalAmount, currencyInfo.code, currencyInfo.locale)}
                          </span>
                        </>
                      ) : (
                        <span className={`text-xs mt-0.5 font-black ${isSelected ? 'text-cyan-200' : 'text-slate-500'}`}>
                          {isSelected ? 'ACTIVA' : 'Libre'}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Cart/Payment Section */}
        <div className={`${compactPOSLayout ? 'h-[44dvh] max-h-[44dvh] min-h-0 overflow-hidden lg:h-full lg:max-h-full lg:min-h-0 lg:w-[360px] xl:w-[380px] 2xl:w-[420px]' : 'min-h-[520px] flex-none overflow-hidden pb-6 lg:h-full lg:max-h-full lg:min-h-0 lg:w-80 lg:pb-0'} pos-panel border-x-0 border-b-0 lg:border-y-0 lg:border-r-0 flex flex-col`}>
          {/* Tabs: Guardar / Cart / Entregas / Salón */}
          <div className="border-b border-white/10 flex bg-black/20 backdrop-blur-xl">
            <button
              onClick={() => { setShowIncomingPanel(false); setShowDineInPanel(false); setShowFindPayPanel(false); }}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 py-2 border-b-2 transition relative ${
                !showIncomingPanel && !showDineInPanel && !showFindPayPanel
                  ? 'border-cyan-300 bg-cyan-300/14 text-white'
                  : 'border-transparent text-slate-400 hover:text-white'
              }`}
            >
              <div className="relative">
                <ShoppingCart className="w-4 h-4" />
                {cart.length > 0 && (
                  <span className="absolute -top-1.5 -right-2 bg-cyan-400 text-slate-950 rounded-full w-4 h-4 text-[9px] font-black flex items-center justify-center">{cart.length}</span>
                )}
              </div>
              <span className="text-[10px] font-bold">Carrito</span>
            </button>
            <button
              onClick={() => { setShowIncomingPanel(true); setShowDineInPanel(false); setShowFindPayPanel(false); }}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 py-2 border-b-2 transition relative ${
                showIncomingPanel && !showDineInPanel && !showFindPayPanel
                  ? 'border-cyan-300 bg-cyan-300/14 text-white'
                  : 'border-transparent text-slate-400 hover:text-white'
              }`}
            >
              <div className="relative">
                <Truck className="w-4 h-4" />
                {incomingOrders.length > 0 && (
                  <span className="absolute -top-1.5 -right-2 bg-red-500 text-white rounded-full w-4 h-4 text-[9px] font-black flex items-center justify-center animate-pulse">{incomingOrders.length}</span>
                )}
              </div>
              <span className="text-[10px] font-bold">Entregas</span>
            </button>
            <button
              onClick={() => { setShowDineInPanel(true); setShowIncomingPanel(false); setShowFindPayPanel(false); }}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 py-2 border-b-2 transition relative ${
                showDineInPanel
                  ? 'border-emerald-400 bg-emerald-400/14 text-white'
                  : 'border-transparent text-slate-400 hover:text-white'
              }`}
            >
              <div className="relative">
                <UtensilsCrossed className="w-4 h-4" />
                {tableGroups.length > 0 && (
                  <span className="absolute -top-1.5 -right-2 bg-emerald-500 text-white rounded-full w-4 h-4 text-[9px] font-black flex items-center justify-center">{tableGroups.length}</span>
                )}
              </div>
              <span className="text-[10px] font-bold">Salón</span>
            </button>
            {!editingPaidReceipt && (
              <button
                type="button"
                onClick={handlePrintPreBill}
                disabled={preBillDisabled}
                className="flex w-14 shrink-0 flex-col items-center justify-center gap-0.5 border-l border-white/10 px-1.5 py-2 text-cyan-100/85 transition hover:bg-cyan-400/12 hover:text-cyan-50 disabled:cursor-not-allowed disabled:opacity-40"
                title="Imprimir cuenta para que el cliente revise antes de pagar"
                aria-label={printingPreBill ? 'Imprimiendo cuenta' : 'Imprimir cuenta'}
              >
                <Printer className={`h-4 w-4 ${printingPreBill ? 'animate-pulse' : ''}`} />
                <span className="text-[10px] font-bold leading-none">Cuenta</span>
              </button>
            )}
          </div>

          {/* Mesas / Dine-in Panel */}
          {showDineInPanel && (
            <div className="flex-1 flex flex-col overflow-hidden">
              {/* Toggle Mapa / Lista */}
              <div className="flex border-b border-white/10 shrink-0 bg-black/18">
                <button
                  onClick={() => setMesasView('map')}
                  className={`flex-1 py-2 text-xs font-black transition ${mesasView === 'map' ? 'text-white bg-cyan-300/14' : 'text-slate-500 hover:text-slate-200'}`}
                >
                  🗺 Mapa
                </button>
                <button
                  onClick={() => setMesasView('list')}
                  className={`flex-1 py-2 text-xs font-black transition ${mesasView === 'list' ? 'text-white bg-cyan-300/14' : 'text-slate-500 hover:text-slate-200'}`}
                >
                  📋 Comandas {tableGroups.length > 0 && `(${tableGroups.length})`}
                </button>
                {(previousTableOrders.length > 0 || mesasView === 'previous') && (
                  <button type="button" onClick={() => setMesasView('previous')}
                    className={`flex-1 py-2 text-xs font-black transition ${mesasView === 'previous' ? 'text-amber-200 bg-amber-300/14' : 'text-slate-400 hover:text-white'}`}>
                    Anteriores ({previousTableOrders.length})
                  </button>
                )}
              </div>

              {mesasView === 'previous' && (
                <div className="flex-1 overflow-y-auto p-3 space-y-3">
                  <p className="text-xs text-amber-200">Cuentas pendientes de otras jornadas. Revisa si ya se cobraron antes de volver a cobrar. Se conservan separadas de las mesas actuales.</p>
                  {previousTableOrders.length === 0 && <p className="text-sm text-slate-400">Sin cuentas anteriores pendientes</p>}
                  {previousTableOrders.map(order => (
                    <div key={order.id} className="rounded-xl border border-amber-300/25 bg-amber-300/5 p-3 space-y-2">
                      <div className="flex justify-between gap-2 text-sm font-bold">
                        <span>Mesa {order.table_number ?? 'sin asignar'}</span>
                        <span>{formatPriceWithCurrency(order.total, currencyInfo.code, currencyInfo.locale)}</span>
                      </div>
                      <p className="text-xs text-amber-200">{formatTableAccountDate(order)}</p>
                      <p className="text-xs text-slate-400 break-all">{order.order_number}</p>
                      <ul className="space-y-1 text-xs text-slate-200">
                        {(order.items || []).map((item, index) => (
                          <li key={index} className="flex justify-between gap-2">
                            <span>{getOrderItemQty(item)} × {item.name}</span>
                            <span className="shrink-0">{formatPriceWithCurrency(item.price * getOrderItemQty(item), currencyInfo.code, currencyInfo.locale)}</span>
                          </li>
                        ))}
                      </ul>
                      <button type="button" onClick={() => reviewPreviousTableOrder(order)} disabled={processingPayment || tableCartSaving || sendingToTable}
                        className="w-full rounded-lg border border-amber-300/40 px-3 py-2 text-sm font-bold text-amber-100 disabled:opacity-50">
                        Revisar cuenta
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Vista Mapa */}
              {mesasView === 'map' && (
                <div className="flex-1 overflow-y-auto">
                  <TableMap
                    tenantId={tenantId}
                    occupiedTableNumbers={tableGroups.map(g => g.tableNumber)}
                    selectedTableNumber={loadedPreviousTableOrder ? null : selectedTableNumber}
                    onBillTable={(tableNumber) => {
                      const group = tableGroups.find(g => g.tableNumber === tableNumber);
                      if (!group) return;
                      loadTableToCart(group.orders);
                    }}
                    onSelectTable={(tableId, tableNumber) => {
                      const group = tableGroups.find(g => g.tableNumber === tableNumber);
                      handleTableShortcutClick(tableId, tableNumber, group?.orders);
                    }}
                  />
                </div>
              )}

              {/* Vista Lista comandas */}
              {mesasView === 'list' && (
                <>
                  {tableGroups.length === 0 ? (
                    <div className="flex-1 flex items-center justify-center text-slate-500">
                      <div className="text-center">
                        <p className="text-3xl mb-2">🍽️</p>
                        <p className="text-sm font-medium">Sin comandas pendientes</p>
                      </div>
                    </div>
                  ) : (
                    <div className="flex-1 overflow-y-auto p-2 space-y-2">
                      {tableGroups.map(group => (
                        <TableGroupCard
                          key={group.tableNumber}
                          group={group}
                          onBillTable={loadTableToCart}
                          onPrintKitchen={printDineInKitchenTicket}
                          onVoidItem={voidOrderItem}
                          expanded={expandedTable === group.tableNumber}
                          onToggleExpand={() =>
                            setExpandedTable(expandedTable === group.tableNumber ? null : group.tableNumber)
                          }
                          currencyInfo={currencyInfo}
                        />
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Find & Pay Panel */}
          {showFindPayPanel && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <POSOrderLookup
                domain={tenantId}
                onOrderSelected={handleOrderSelected}
                onVoidOrder={voidCompletedSale}
                onRemoveItem={removeReceiptItem}
              />
            </div>
          )}

          {/* Cart Content - Only show when not in any special panel */}
          {!showIncomingPanel && !showDineInPanel && !showFindPayPanel && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {loadedOrderId && (
                <div className={`mx-2 mt-2 rounded-xl border px-3 py-2 flex items-center gap-2 ${
                  editingPaidReceipt
                    ? 'border-cyan-300/30 bg-cyan-400/10'
                    : 'border-red-400/25 bg-red-500/10'
                }`}>
                  <Archive className={`w-3.5 h-3.5 shrink-0 ${editingPaidReceipt ? 'text-cyan-200' : 'text-red-200'}`} />
                  <div className="flex-1 min-w-0">
                    <p className={`font-bold text-xs ${editingPaidReceipt ? 'text-cyan-100' : 'text-red-100'}`}>
                      {editingPaidReceipt
                        ? `Editando recibo ${loadedOrderContext.orderNumber || ''}`
                        : 'Ticket cargado para cobrar'}
                    </p>
                    <p className={`text-xs ${editingPaidReceipt ? 'text-cyan-200/75' : 'text-red-200/70'}`}>
                      {editingPaidReceipt
                        ? editedReceiptDifference > 0
                          ? `Diferencia por cobrar: ${formatPriceWithCurrency(editedReceiptDifference, currencyInfo.code, currencyInfo.locale)}`
                          : editedReceiptDifference < 0
                            ? `Diferencia a devolver: ${formatPriceWithCurrency(Math.abs(editedReceiptDifference), currencyInfo.code, currencyInfo.locale)}`
                            : 'Sin diferencia de dinero. Solo guarda los cambios.'
                        : 'Puedes cobrarlo o anularlo si el cliente cancelo.'}
                    </p>
                  </div>
                  {editingPaidReceipt ? (
                    <button
                      onClick={() => {
                        resetCurrentCartForNextCustomer();
                        setToast({ message: 'Edicion cancelada. TPV listo para una venta nueva.', type: 'success' });
                      }}
                      className="shrink-0 text-xs text-cyan-100 hover:text-white font-bold border border-cyan-300/35 hover:border-cyan-200 rounded-lg px-2 py-1 transition"
                    >
                      Cancelar
                    </button>
                  ) : (
                    <button
                      onClick={() => {
                        const order = incomingOrders.find((item) => item.id === loadedOrderId);
                        cancelIncomingOrder(loadedOrderId, order?.order_number || 'ticket cargado');
                      }}
                      disabled={cancellingOrderId === loadedOrderId}
                      className="shrink-0 text-xs text-red-100 hover:text-white font-bold border border-red-400/40 hover:border-red-300 rounded-lg px-2 py-1 transition disabled:opacity-50"
                    >
                      {cancellingOrderId === loadedOrderId ? 'Anulando...' : 'Anular'}
                    </button>
                  )}
                </div>
              )}

              {cartRecoveryRequired && (
                <div className="m-2 rounded-xl border border-amber-300/40 bg-amber-300/10 p-3 text-xs text-amber-100 space-y-2">
                  <p className="font-bold">Verifica la cuenta recuperada antes de cobrar</p>
                  <p>{billingOrderIds.length ? 'Conservamos la referencia a la mesa. Necesitamos conexión para comprobar que sigue pendiente.' : 'Este carrito antiguo no indica si pertenece a una mesa. Carga la cuenta desde Salón o confirma que es una venta nueva.'}</p>
                  {billingOrderIds.length > 0 ? (
                    <button type="button" onClick={() => { void restoreCart(); }} className="rounded-lg border border-amber-300/40 px-3 py-2 font-bold">Reintentar verificación</button>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" onClick={() => { setShowDineInPanel(true); setMesasView('list'); }} className="rounded-lg border border-amber-300/40 px-3 py-2 font-bold">Cargar desde Salón</button>
                      <button type="button" onClick={() => { setCartRecoveryRequired(false); setBillingOrderIds([]); setSelectedTableId(null); setSelectedTableNumber(null); setPosMode('simple'); }} className="rounded-lg border border-white/20 px-3 py-2 font-bold">Es una venta nueva</button>
                    </div>
                  )}
                </div>
              )}

              {/* Mesa billing indicator */}
          {billingOrderIds.length > 0 && selectedTableNumber && (
              <div className="mx-2 mt-2 pos-total-band rounded-xl px-3 py-2 flex items-center gap-2">
              <UtensilsCrossed className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-emerald-300 font-bold text-xs">Cobrando Mesa {selectedTableNumber}</p>
                <p className={`text-xs ${loadedPreviousTableOrder ? 'text-amber-200' : 'text-emerald-400/70'}`}>
                  {loadedPreviousTableOrder ? `Cuenta anterior · ${formatTableAccountDate(loadedPreviousTableOrder)}` : 'Cuenta de mesa acumulada'}
                </p>
              </div>
              {androidTapToPayAvailable && (
                <button
                  type="button"
                  onClick={handleAndroidTapToPayTable}
                  disabled={processingPayment}
                  className="shrink-0 rounded-lg border border-cyan-300/35 bg-cyan-400/15 px-2 py-1 text-xs font-black text-cyan-100 transition hover:bg-cyan-400/25 disabled:opacity-50"
                >
                  Tap to Pay
                </button>
              )}
              <button
                type="button"
                onClick={toggleSplitBillMode}
                disabled={processingPayment}
                className={`shrink-0 rounded-lg border px-2 py-1 text-xs font-black transition disabled:opacity-50 ${
                  splitBillMode
                    ? 'border-amber-300 bg-amber-300/18 text-amber-100'
                    : 'border-cyan-300/35 bg-cyan-400/15 text-cyan-100 hover:bg-cyan-400/25'
                }`}
              >
                {splitBillMode ? 'Dividiendo' : 'Dividir'}
              </button>
              <button
                onClick={() => {
                  invalidatePendingCartSync();
                  invalidatePendingTableCartSync();
                  setCart([]);
                  setBillingOrderIds([]);
                  setSplitBillMode(false);
                  setSplitSelections({});
                  setSelectedTableId(null);
                  setSelectedTableNumber(null);
                  setSelectedStaffId(null);
                  setSelectedStaffName('');
                  setPosMode('simple');
                }}
                className="shrink-0 text-xs text-red-300 hover:text-red-100 font-bold border border-red-500/35 hover:border-red-400 rounded-lg px-2 py-1 transition"
              >
                Cancelar
              </button>
            </div>
          )}

          {/* Cart Items List */}
          <div className={`${compactPOSLayout ? 'min-h-[120px] flex-[1_1_220px] overflow-y-auto overscroll-contain pr-1 [scrollbar-gutter:stable] lg:min-h-[190px] lg:flex-[1_1_250px]' : 'min-h-28 max-h-48 overflow-y-auto'}`}>
            {cart.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-slate-500 py-8">
                <ShoppingCart className="w-8 h-8 mb-2 opacity-30" />
                <p className="text-xs">Carrito vacío</p>
              </div>
            ) : (
              <div className={`${compactPOSLayout ? 'space-y-1 p-1.5 pb-3' : 'p-2 space-y-1'}`}>
                {cart.map((item) => {
                  const lineKey = getPOSCartLineKey(item);
                  const splitQty = Math.min(item.quantity, Math.max(0, Number(splitSelections[lineKey] || 0)));
                  const isSplitSelected = splitBillMode && splitQty > 0;
                  return (
                  <div key={lineKey} className={`pos-card flex items-center gap-2 rounded-xl px-2 ${compactPOSLayout ? 'py-1' : 'py-1.5'} ${isSplitSelected ? 'border-amber-300/45 bg-amber-300/10' : ''}`}>
                    <div className="flex-1 min-w-0">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <p className="min-w-0 truncate text-xs font-semibold text-white">
                          {item.name}
                        </p>
                        {item.is_manual && !splitBillMode && (
                          <button
                            type="button"
                            onClick={() => {
                              void renameManualCartItem(item);
                            }}
                            className="grid h-6 w-6 shrink-0 place-items-center rounded-lg border border-cyan-300/25 bg-cyan-300/10 text-cyan-100 transition hover:bg-cyan-300/18 active:scale-95"
                            title="Editar nombre"
                            aria-label="Editar nombre del producto manual"
                          >
                            <PencilLine className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      <p className="text-emerald-300 text-xs font-black">
                        {splitBillMode
                          ? `${splitQty}/${item.quantity} - ${formatPriceWithCurrency(item.price * splitQty, currencyInfo.code, currencyInfo.locale)}`
                          : formatPriceWithCurrency(item.price * item.quantity, currencyInfo.code, currencyInfo.locale)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => splitBillMode
                          ? updateSplitSelection(lineKey, splitQty - 1)
                          : updateQuantity(lineKey, item.quantity - 1)}
                        className="w-6 h-6 rounded-lg bg-white/10 hover:bg-white/16 text-white font-black text-sm flex items-center justify-center transition active:scale-90"
                      >
                        −
                      </button>
                      <span className="text-white font-bold text-xs w-5 text-center">{splitBillMode ? splitQty : item.quantity}</span>
                      <button
                        onClick={() => splitBillMode
                          ? updateSplitSelection(lineKey, splitQty + 1)
                          : updateQuantity(lineKey, item.quantity + 1)}
                        className="w-6 h-6 rounded-lg bg-white/10 hover:bg-white/16 text-white font-black text-sm flex items-center justify-center transition active:scale-90"
                      >
                        +
                      </button>
                      {!splitBillMode && (
                        <button
                          onClick={() => removeFromCart(lineKey)}
                          className="w-6 h-6 rounded-lg bg-red-500/16 hover:bg-red-500/26 text-red-300 hover:text-white font-black text-xs flex items-center justify-center transition active:scale-90 ml-0.5"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>

              <div className={`${compactPOSLayout ? 'shrink-0 overflow-visible border-t border-white/10 pb-1' : ''}`}>
          {/* Totals */}
          <div className={`border-b border-white/10 ${compactPOSLayout ? 'px-2 py-1' : 'px-3 py-2'} ${compactPOSLayout ? 'space-y-0.5' : 'space-y-2'} bg-black/18 text-sm backdrop-blur-xl`}>
            <div className={`${compactPOSLayout ? 'space-y-1' : 'space-y-1.5'} text-xs`}>
              <div className={compactPOSLayout ? 'hidden' : 'flex justify-between'}>
                <span className="text-slate-400">Subtotal:</span>
                <span className="font-semibold text-slate-200">{formatPriceWithCurrency(activeSubtotal, currencyInfo.code, currencyInfo.locale)}</span>
              </div>
              {splitBillMode && (
                <div className="flex justify-between rounded-lg border border-amber-300/30 bg-amber-300/10 px-2 py-1">
                  <span className="font-bold text-amber-100">Pago dividido:</span>
                  <span className="font-black text-amber-100">{splitPaymentItems.reduce((sum, item) => sum + item.quantity, 0)} item(s)</span>
                </div>
              )}
              {discount > 0 && (
                <div className="flex justify-between bg-green-500/20 px-2 py-1.5 rounded-lg border border-green-500/30">
                  <span className="text-green-400 font-medium">Descuento:</span>
                  <span className="font-bold text-green-300">-{formatPriceWithCurrency(discount, currencyInfo.code, currencyInfo.locale)}</span>
                </div>
              )}
              {taxRate > 0 && !compactPOSLayout && (
                <div className="flex justify-between">
                  <span className="text-slate-400">{taxIncluded ? 'IVA incluido' : 'IVA'} ({taxRate}%):</span>
                  <span className="font-semibold text-slate-200">{formatPriceWithCurrency(taxAmount, currencyInfo.code, currencyInfo.locale)}</span>
                </div>
              )}
              {cartDeliveryFee > 0 && (
                <div className="flex justify-between rounded-lg border border-amber-300/25 bg-amber-300/10 px-2 py-1">
                  <span className="text-amber-200 font-bold">Domicilio:</span>
                  <span className="font-black text-amber-100">{formatPriceWithCurrency(cartDeliveryFee, currencyInfo.code, currencyInfo.locale)}</span>
                </div>
              )}
            </div>
          </div>

          {/* Mesa indicator + staff selector */}
          {selectedTableNumber ? (
            <div className={`border-b border-white/10 px-2 ${billingOrderIds.length > 0 ? 'py-1.5' : 'py-2'} space-y-1.5`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <UtensilsCrossed className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300 font-bold text-xs">
                    {billingOrderIds.length > 0 ? `Cobrando Mesa ${selectedTableNumber}` : `Mesa ${selectedTableNumber}`}
                  </span>
                </div>
                <button
                  onClick={() => {
                    setSelectedTableId(null);
                    setSelectedTableNumber(null);
                    setSelectedStaffId(null);
                    setSelectedStaffName('');
                    setPosMode('simple');
                  }}
                  className="text-slate-500 hover:text-red-300 text-xs transition-colors"
                >
                  ✕ Quitar
                </button>
              </div>
              {billingOrderIds.length > 0 ? (
                <p className="rounded-lg border border-emerald-300/25 bg-emerald-400/10 px-2 py-1 text-[11px] font-black text-emerald-100">
                  Cuenta lista para cobrar
                </p>
              ) : (
                <p className="rounded-lg border border-emerald-300/25 bg-emerald-400/10 px-2 py-1 text-[11px] font-black text-emerald-100">
                  Mesa lista
                </p>
              )}
              {billingOrderIds.length === 0 && (
                <button
                  onClick={() => handleSendCartToTable()}
                  disabled={cart.length === 0 || sendingToTable}
                  className="w-full rounded-xl border border-emerald-300/35 bg-emerald-400/16 px-3 py-2.5 text-sm font-black text-emerald-100 transition hover:border-emerald-200 hover:bg-emerald-400/24 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {sendingToTable ? 'Enviando...' : `Enviar a Mesa ${selectedTableNumber}`}
                </button>
              )}
            </div>
          ) : (
            <div className="border-b border-white/10 px-2 py-1.5 space-y-1">
              <p className="text-cyan-100/42 text-xs font-black uppercase">Tipo de pedido</p>
              <div className={`grid gap-1 ${deliveryEnabled ? 'grid-cols-3' : 'grid-cols-2'}`}>
                <button
                  onClick={() => setPosOrderType('takeaway')}
                  className={`min-w-0 truncate rounded-lg px-1 py-1 text-[11px] font-bold transition ${
                    posOrderType === 'takeaway'
                      ? 'bg-cyan-300/18 text-cyan-50 border border-cyan-300/35'
                      : 'bg-white/10 text-slate-400 hover:text-slate-100 border border-white/10'
                  }`}
                >
                  🥡 Para llevar
                </button>
                <button
                  onClick={() => setPosOrderType('pickup')}
                  className={`min-w-0 truncate rounded-lg px-1 py-1 text-[11px] font-bold transition ${
                    posOrderType === 'pickup'
                      ? 'bg-cyan-300/18 text-cyan-50 border border-cyan-300/35'
                      : 'bg-white/10 text-slate-400 hover:text-slate-100 border border-white/10'
                  }`}
                >
                  🏠 Para recoger
                </button>
                {deliveryEnabled && (
                  <>
                    <button
                      onClick={() => {
                        setPosOrderType('delivery');
                        setSelectedDeliveryZoneId(null);
                      }}
                      className={`flex min-w-0 items-center justify-center gap-1 rounded-lg border px-1 py-1 text-[11px] font-bold transition ${
                        posOrderType === 'delivery'
                          ? 'bg-amber-300/20 text-amber-50 border border-amber-300/45 shadow-lg shadow-amber-900/20'
                          : 'bg-white/10 text-slate-400 hover:text-slate-100 border border-white/10'
                      }`}
                      title="Pedido por llamada con cobro de domicilio"
                    >
                      <Truck className="h-3.5 w-3.5" />
                      <span className="truncate">Domicilio</span>
                    </button>
                    {posOrderType === 'delivery' && deliveryOptions.length > 0 && (
                      <div className="col-span-3 mt-1 grid max-h-24 grid-cols-2 gap-1 overflow-y-auto rounded-lg border border-amber-300/20 bg-amber-300/8 p-1 pr-1 [scrollbar-width:thin] [scrollbar-color:rgba(251,191,36,0.55)_rgba(15,23,42,0.35)]">
                        {deliveryOptions.map((zone) => {
                          const active = selectedDeliveryZone?.id === zone.id;
                          return (
                            <button
                              key={zone.id}
                              onClick={() => {
                                setPosOrderType('delivery');
                                if (editingPaidReceipt) {
                                  applyDeliveryZoneToLoadedReceipt(active ? null : zone);
                                } else {
                                  setSelectedDeliveryZoneId(active ? null : zone.id);
                                }
                              }}
                              className={`min-h-10 rounded-lg border px-2 py-1 text-left transition ${
                                active
                                  ? 'border-amber-100 bg-amber-300/30 text-amber-50 ring-1 ring-amber-100/60'
                                  : 'border-white/10 bg-black/20 text-slate-300 hover:border-amber-300/35'
                              }`}
                              title={active ? 'Quitar este valor de domicilio' : 'Seleccionar valor de domicilio'}
                            >
                              <span className="flex items-center justify-between gap-2">
                                <span className="min-w-0">
                                  <span className="block truncate text-[11px] font-black">{zone.name}</span>
                                  <span className="block text-xs font-black text-amber-200">
                                    {formatPriceWithCurrency(zone.fee, currencyInfo.code, currencyInfo.locale)}
                                  </span>
                                </span>
                                {active && (
                                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-red-500 text-white">
                                    <X className="h-3.5 w-3.5" />
                                  </span>
                                )}
                              </span>
                              {active && (
                                <span className="mt-0.5 block text-[10px] font-black uppercase text-red-100">
                                  Toca para quitar
                                </span>
                              )}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => {
                            setPosOrderType('takeaway');
                            if (editingPaidReceipt) {
                              applyDeliveryZoneToLoadedReceipt(null);
                            } else {
                              setSelectedDeliveryZoneId(null);
                            }
                          }}
                          className="col-span-2 min-h-9 rounded-lg border border-red-300/25 bg-red-400/10 px-2 py-1 text-center text-[11px] font-black text-red-100 transition hover:border-red-200/50 hover:bg-red-400/18"
                        >
                          Quitar domicilio
                        </button>
                      </div>
                    )}
                    {posOrderType === 'delivery' && deliveryOptions.length > 0 && !selectedDeliveryZone && (
                      <p className="col-span-3 text-center text-[11px] font-bold text-amber-100">
                        Selecciona el valor del domicilio
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {/* Payment Component */}
              <div className={`${compactPOSLayout ? 'px-2 pb-1 pt-0.5' : 'px-2 pb-[calc(env(safe-area-inset-bottom)+1.25rem)] pt-1 lg:pb-1'}`}>
                {editingPaidReceipt ? (
                  <div className="rounded-xl border border-cyan-300/30 bg-cyan-400/10 p-2">
                    <div className="mb-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-xs">
                      <div className="flex justify-between text-slate-300">
                        <span>Recibo anterior</span>
                        <strong>{formatPriceWithCurrency(loadedOrderContext?.originalTotal || 0, currencyInfo.code, currencyInfo.locale)}</strong>
                      </div>
                      {loadedOrderDeliveryFee > 0 && (
                        <div className="mt-1 flex items-center justify-between gap-2 rounded-lg border border-amber-300/25 bg-amber-300/10 px-2 py-1 text-amber-100">
                          <span className="min-w-0 truncate font-bold">
                            Domicilio {formatPriceWithCurrency(loadedOrderDeliveryFee, currencyInfo.code, currencyInfo.locale)}
                          </span>
                          <button
                            type="button"
                            onClick={removeDeliveryFromLoadedReceipt}
                            disabled={processingPayment}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-red-500 text-white transition hover:bg-red-400 disabled:opacity-50"
                            title="Quitar domicilio del recibo"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      )}
                      <div className="mt-1 flex justify-between text-cyan-100">
                        <span>Nuevo total</span>
                        <strong>{formatPriceWithCurrency(editedReceiptTotal, currencyInfo.code, currencyInfo.locale)}</strong>
                      </div>
                    </div>
                    {editedReceiptDifference !== 0 && (
                      <div className={`mb-2 rounded-lg px-3 py-2 text-center text-sm font-black ${
                        editedReceiptDifference > 0
                          ? 'border border-emerald-300/35 bg-emerald-400/15 text-emerald-100'
                          : 'border border-amber-300/35 bg-amber-400/15 text-amber-100'
                      }`}>
                        {editedReceiptDifference > 0
                          ? `Ingresa ${formatPriceWithCurrency(editedReceiptDifference, currencyInfo.code, currencyInfo.locale)}`
                          : `Devolver ${formatPriceWithCurrency(Math.abs(editedReceiptDifference), currencyInfo.code, currencyInfo.locale)}`}
                      </div>
                    )}
                    <div className="mb-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2">
                      <p className="mb-2 text-[11px] font-black uppercase text-slate-400">Forma de pago</p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setPaymentMethod('cash')}
                          disabled={processingPayment}
                          className={`flex min-h-10 items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-black transition ${
                            paymentMethod === 'cash'
                              ? 'border-amber-300 bg-amber-300/20 text-amber-50'
                              : 'border-white/10 bg-white/10 text-slate-300 hover:text-white'
                          } disabled:opacity-50`}
                        >
                          <DollarSign className="h-4 w-4" />
                          Efectivo
                        </button>
                        <button
                          type="button"
                          onClick={() => setPaymentMethod('stripe')}
                          disabled={processingPayment}
                          className={`flex min-h-10 items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-black transition ${
                            paymentMethod === 'stripe'
                              ? 'border-cyan-300 bg-cyan-300/20 text-cyan-50'
                              : 'border-white/10 bg-white/10 text-slate-300 hover:text-white'
                          } disabled:opacity-50`}
                        >
                          <CreditCard className="h-4 w-4" />
                          Tarjeta
                        </button>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => processPaymentAfterReceipt(undefined, true)}
                      disabled={cart.length === 0 || processingPayment}
                      className="w-full rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 px-3 py-3 text-sm font-black text-white shadow-lg shadow-cyan-950/30 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {processingPayment
                        ? 'Guardando...'
                        : editedReceiptDifference > 0
                          ? `Ingresar ${formatPriceWithCurrency(editedReceiptDifference, currencyInfo.code, currencyInfo.locale)} y guardar`
                          : editedReceiptDifference < 0
                            ? `Guardar devolucion ${formatPriceWithCurrency(Math.abs(editedReceiptDifference), currencyInfo.code, currencyInfo.locale)}`
                            : 'Guardar cambios y reimprimir'}
                    </button>
                    <p className="mt-1.5 text-center text-[11px] font-semibold text-cyan-100/70">
                      Se actualiza el recibo y se reimprime con el nuevo total.
                    </p>
                  </div>
                ) : (
                  <>
                    <POSPayment
                      key={paymentResetKey}
                      total={paymentBaseTotal}
                      tip={tip}
                      onTipChange={setTip}
                      paymentMethod={paymentMethod}
                      onPaymentMethodChange={setPaymentMethod}
                      printReceipt={printReceiptAfterPayment}
                      onPrintReceiptChange={handlePrintReceiptPreferenceChange}
                      onProceedPayment={handleShowReceipt}
                      disabled={
                        cart.length === 0 ||
                        (splitBillMode && splitPaymentItems.length === 0) ||
                        !hasRequiredDeliveryZone ||
                        tableCartSaving || cartRecoveryRequired
                      }
                      loading={processingPayment}
                      country={country}
                      compact={compactPOSLayout}
                      showTipControl={!compactPOSLayout}
                    />
                  </>
                )}
              </div>
          </div>
            </div>
          )}

          {/* Incoming Orders Panel */}
          {showIncomingPanel && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="p-2 border-b border-white/10 shrink-0">
                <button
                  onClick={() => {
                    setShowFindPayPanel(true);
                    setShowIncomingPanel(false);
                    setShowDineInPanel(false);
                  }}
                  className="w-full pos-action text-xs"
                  title="Buscar ticket del cliente para cobrar"
                >
                  <Search className="w-4 h-4" />
                  Buscar ticket para cobrar
                </button>
              </div>
              {incomingOrders.length === 0 ? (
                <div className="flex-1 flex items-center justify-center text-slate-500">
                  <div className="text-center">
                    <p className="text-3xl mb-2">📦</p>
                    <p className="text-sm">No hay pedidos pendientes</p>
                    <p className="text-xs text-muted-foreground mt-1">Los pedidos a domicilio y para recoger aparecerán aquí</p>
                  </div>
                </div>
              ) : (
                <div className="flex-1 overflow-y-auto p-2 space-y-2">
                  {incomingOrders.map((order) => (
                    <IncomingOrderCard
                      key={order.id}
                      order={order}
                      onUpdateStatus={async (orderId, status) => {
                        await fetch(`/api/orders/${orderId}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status }),
                        });
                        await fetchIncomingOrders();
                      }}
                      onLoadForPayment={handleOrderSelected}
                      onCancelOrder={(order) => cancelIncomingOrder(order.id, order.order_number)}
                      cancelling={cancellingOrderId === order.id}
                      currencyInfo={currencyInfo}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* New Order Notification */}
      {orderNotification && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 bg-gray-900 border-2 border-emerald-500 rounded-2xl shadow-2xl shadow-emerald-900/40 px-5 py-4 flex items-start gap-3 max-w-sm w-full">
          <div className="bg-emerald-500/20 rounded-xl p-2 shrink-0">
            <UtensilsCrossed className="w-5 h-5 text-emerald-400" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-white font-black text-sm">
              🔔 Nueva comanda{orderNotification.tableNumber ? ` — Mesa ${orderNotification.tableNumber}` : ''}
            </p>
            {orderNotification.waiter && (
              <p className="text-emerald-400 text-xs mt-0.5">Mesero: {orderNotification.waiter}</p>
            )}
            <div className="mt-1.5 space-y-0.5">
              {orderNotification.items.slice(0, 5).map((item, i) => (
                <p key={i} className="text-gray-300 text-xs">{item}</p>
              ))}
              {orderNotification.items.length > 5 && (
                <p className="text-gray-500 text-xs">+{orderNotification.items.length - 5} más...</p>
              )}
            </div>
          </div>
          <button
            onClick={() => setOrderNotification(null)}
            className="text-gray-500 hover:text-white text-lg leading-none shrink-0 mt-0.5 transition-colors"
          >✕</button>
        </div>
      )}

      <NumericKeyboard
        isOpen={showTipKeyboard}
        title="Propina"
        initialValue={tip}
        onConfirm={(value) => {
          setTip(value);
          setShowTipKeyboard(false);
        }}
        onCancel={() => setShowTipKeyboard(false)}
        allowDecimal={true}
      />

      <NumericKeyboard
        isOpen={showManualItemPriceKeyboard}
        title={manualItemName || MANUAL_CHARGE_NAME}
        initialValue={0}
        onConfirm={(value) => {
          if (manualItemName) {
            addManualItemToCart(manualItemName, value);
          }
          setShowManualItemPriceKeyboard(false);
          setManualItemName(null);
        }}
        onCancel={() => {
          setShowManualItemPriceKeyboard(false);
          setManualItemName(null);
        }}
        allowDecimal={true}
      />

      {touchTextRequest && (
        <TextKeyboard
          isOpen={Boolean(touchTextRequest)}
          title={touchTextRequest.title}
          value={touchTextValue}
          onChange={setTouchTextValue}
          onConfirm={confirmTouchText}
          onCancel={cancelTouchText}
          maxLength={touchTextRequest.maxLength}
          multiline={touchTextRequest.multiline}
        />
      )}

      {/* Toast Notifications */}
      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          duration={toast.duration ?? 3000}
          onClose={() => setToast(null)}
        />
      )}

      {/* Cash Closing Modal */}
      {cashClosingStats && (
        <CashClosingModal
          isOpen={showCashClosing}
          onClose={() => {
            setShowCashClosing(false);
            setCashClosingStats(null);
            setCashClosingMode(null);
            setOfflineClosingPreview(null);
          }}
          onConfirm={handleSaveCashClosing}
          data={{
            ...cashClosingStats,
            staffName: selectedStaffName || getLoggedStaffFromBrowser(tenantId).staffName || 'Sin asignar',
          }}
          country={country}
          isLoading={closingLoading}
          mode={cashClosingMode || 'current'}
          offlinePreview={offlineClosingPreview || undefined}
          readOnlyReason={offlineClosingPreview ? 'Datos disponibles en este TPV. El cierre definitivo necesita conexión y sincronización.'
            : !isOnline ? 'Sin conexión: esta es la última consulta cargada. Conecta el TPV antes de guardar el cierre.'
            : offlinePendingCount > 0 ? 'Hay ventas locales pendientes de sincronizar. Espera a que se sincronicen antes de guardar el cierre.' : undefined}
        />
      )}

      {showNewProduct && <POSNewProductModal tenantId={tenantId} categories={categories} initialCategoryId={selectedCategory}
        currency={currencyInfo} getToken={getFreshCSRFToken} onCreated={handleProductCreated}
        onClose={() => setShowNewProduct(false)} portalTarget={heldAccountsPortalTarget} />}

      <BillPaymentModal
        isOpen={showBillPayment}
        onClose={closeBillPaymentModal}
        onConfirm={handleSaveBillPayment}
        country={country}
        mode={billPaymentMethod}
      />
    </div>
  );
}
