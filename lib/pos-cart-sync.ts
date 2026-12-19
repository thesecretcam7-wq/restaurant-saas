import type { createClient } from '@supabase/supabase-js';

export interface CartData {
  draftId?: string;
  items: Array<{
    menu_item_id: string;
    name: string;
    price: number;
    quantity: number;
    is_manual?: boolean;
    notes?: string;
  }>;
  discount: number;
  discountCode: string;
  paymentMethod: 'cash' | 'stripe' | 'mixed';
  posMode: 'simple' | 'table';
  selectedStaffId: string | null;
  selectedStaffName: string;
  selectedTableId: string | null;
  selectedTableNumber: number | null;
  tip?: number;
  taxRate?: number;
  taxIncluded?: boolean;
  readonly?: boolean;
  loadedOrderId?: string;
  billingOrderIds?: string[];
}

// Short-lived acknowledgements only. Never cache a failed or ambiguous write,
// or carry an acknowledgement across a payment/cart abandonment.
const cartWriteAcks = new WeakMap<object, Map<string, { generation: number; signature?: string; until?: number }>>();
function cartWriteState(client: object, key: string) {
  let states = cartWriteAcks.get(client);
  if (!states) { states = new Map(); cartWriteAcks.set(client, states); }
  let state = states.get(key);
  if (!state) { state = { generation: 0 }; states.set(key, state); }
  return state;
}

// Get or create a unique session ID for this device/browser
export function getCartSessionId(): string {
  if (typeof window === 'undefined') return '';
  
  const key = 'pos-session-id';
  let sessionId = localStorage.getItem(key);
  
  if (!sessionId) {
    const random = typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,'0')).join('');
    sessionId = `session-${random}`;
    localStorage.setItem(key, sessionId);
  }
  
  return sessionId;
}

// Save cart to Supabase
export async function saveCartToSupabase(
  tenantId: string,
  cartData: CartData,
  supabase: any
): Promise<boolean> {
  try {
    if (!tenantId) return false;

    const sessionId = getCartSessionId();
    const state = cartWriteState(supabase, `${tenantId}:${sessionId}`);
    const signature = JSON.stringify(cartData);
    if (state.signature === signature && (state.until || 0) > Date.now()) return true;
    const generation = ++state.generation;
    delete state.signature;
    const rememberWrite = () => {
      if (state.generation === generation) { state.signature = signature; state.until = Date.now() + 15_000; }
    };
    const subtotal = cartData.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const taxableSubtotal = Math.max(0, subtotal - cartData.discount);
    const tax = !cartData.taxIncluded && cartData.taxRate && cartData.taxRate > 0 ? taxableSubtotal * (cartData.taxRate / 100) : 0;
    const total = taxableSubtotal + tax + (cartData.tip ?? 0);

    // Only reuse the latest active cart. Historical rows stay abandoned.
    const { data: existingCart, error: existingCartError } = await supabase
      .from('pos_carts')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('cart_session_id', sessionId)
      .is('abandoned_at', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingCartError) {
      console.error('Error finding active POS cart:', existingCartError);
      return false;
    }

    if (existingCart) {
      // Update existing cart
      const { data: updatedCart, error } = await supabase
        .from('pos_carts')
        .update({
          items: cartData.items,
          discount: cartData.discount,
          discount_code: cartData.discountCode || null,
          subtotal,
          total,
          payment_method: cartData.paymentMethod,
          pos_mode: cartData.posMode,
          selected_staff_id: cartData.selectedStaffId || null,
          selected_staff_name: cartData.selectedStaffName || null,
          selected_table_id: cartData.selectedTableId || null,
          selected_table_number: cartData.selectedTableNumber || null,
          cart_context: { version: 1, draftId: cartData.draftId, billingOrderIds: cartData.billingOrderIds || [], loadedOrderId: cartData.loadedOrderId || null },
        })
        .eq('id', existingCart.id)
        .eq('tenant_id', tenantId)
        .eq('cart_session_id', sessionId)
        .is('abandoned_at', null)
        .select('id')
        .maybeSingle();

      if (!error && updatedCart?.id === existingCart.id) { rememberWrite(); return true; }
      return false;
    } else {
      // Create new cart
      const { error } = await supabase
        .from('pos_carts')
        .insert({
          tenant_id: tenantId,
          cart_session_id: sessionId,
          items: cartData.items,
          discount: cartData.discount,
          discount_code: cartData.discountCode || null,
          subtotal,
          total,
          payment_method: cartData.paymentMethod,
          pos_mode: cartData.posMode,
          selected_staff_id: cartData.selectedStaffId || null,
          selected_staff_name: cartData.selectedStaffName || null,
          selected_table_id: cartData.selectedTableId || null,
          selected_table_number: cartData.selectedTableNumber || null,
          cart_context: { version: 1, draftId: cartData.draftId, billingOrderIds: cartData.billingOrderIds || [], loadedOrderId: cartData.loadedOrderId || null },
        });

      if (!error) rememberWrite();
      return !error;
    }
  } catch (error) {
    console.error('Error saving cart to Supabase:', error);
    return false;
  }
}

// Load cart from Supabase
export async function loadCartFromSupabase(
  tenantId: string,
  supabase: any
): Promise<CartData | null> {
  try {
    if (!tenantId) return null;

    const sessionId = getCartSessionId();
    const { data: cart, error } = await supabase
      .from('pos_carts')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('cart_session_id', sessionId)
      .is('abandoned_at', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !cart) return null;

    return {
      draftId: typeof cart.cart_context?.draftId === 'string' ? cart.cart_context.draftId : undefined,
      items: cart.items || [],
      discount: cart.discount || 0,
      discountCode: cart.discount_code || '',
      paymentMethod: cart.payment_method || 'cash',
      posMode: cart.pos_mode || 'simple',
      selectedStaffId: cart.selected_staff_id || null,
      selectedStaffName: cart.selected_staff_name || '',
      selectedTableId: cart.selected_table_id || null,
      selectedTableNumber: cart.selected_table_number || null,
      readonly: cart.cart_context?.readonly || cart.readonly || false,
      loadedOrderId: cart.cart_context?.loadedOrderId || cart.loaded_order_id || undefined,
      billingOrderIds: Array.isArray(cart.cart_context?.billingOrderIds)
        ? cart.cart_context.billingOrderIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
        : undefined,
    };
  } catch (error) {
    console.error('Error loading cart from Supabase:', error);
    return null;
  }
}

// Mark cart as abandoned (when payment is completed)
// Clear only this browser's carts; another terminal may still be serving a sale.
export async function abandonCart(
  tenantId: string,
  supabase: any
): Promise<boolean> {
  try {
    if (!tenantId) return false;

    const sessionId = getCartSessionId();
    if (!sessionId) return false;
    const state = cartWriteState(supabase, `${tenantId}:${sessionId}`);
    state.generation += 1;
    delete state.signature;
    const { error } = await supabase
      .from('pos_carts')
      .update({ abandoned_at: new Date().toISOString() })
      .eq('tenant_id', tenantId)
      .eq('cart_session_id', sessionId)
      .is('abandoned_at', null);

    return !error;
  } catch (error) {
    console.error('Error abandoning cart:', error);
    return false;
  }
}

// Clear only the current POS browser session so deleted items do not come back after refresh.
export async function abandonCurrentCartSession(
  tenantId: string,
  supabase: any
): Promise<boolean> {
  try {
    if (!tenantId) return false;

    const sessionId = getCartSessionId();
    if (!sessionId) return false;
    const state = cartWriteState(supabase, `${tenantId}:${sessionId}`);
    state.generation += 1;
    delete state.signature;

    const { error } = await supabase
      .from('pos_carts')
      .update({ abandoned_at: new Date().toISOString() })
      .eq('tenant_id', tenantId)
      .eq('cart_session_id', sessionId)
      .is('abandoned_at', null);

    return !error;
  } catch (error) {
    console.error('Error clearing current POS cart session:', error);
    return false;
  }
}

// Get abandoned carts (for reporting/analytics)
export async function getAbandonedCarts(
  tenantId: string,
  hoursAgo: number = 24,
  supabase: ReturnType<typeof createClient>
) {
  try {
    const cutoffTime = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();

    const { data: carts, error } = await supabase
      .from('pos_carts')
      .select('*')
      .eq('tenant_id', tenantId)
      .not('abandoned_at', 'is', null)
      .gt('abandoned_at', cutoffTime)
      .order('abandoned_at', { ascending: false });

    if (error) return [];
    return carts || [];
  } catch (error) {
    console.error('Error getting abandoned carts:', error);
    return [];
  }
}

// Load existing order into cart for payment
export async function loadOrderToCart(
  tenantId: string,
  orderId: string,
  order: any,
  supabase: any
): Promise<boolean> {
  try {
    if (!tenantId || !orderId) return false;

    const sessionId = getCartSessionId();
    const state = cartWriteState(supabase, `${tenantId}:${sessionId}`);
    state.generation += 1;
    delete state.signature;

    // Convert order items to cart format
    const items = (order.items || []).map((item: any) => ({
      menu_item_id: item.menu_item_id || item.item_id || item.id || `item-${Date.now()}`,
      name: item.name,
      price: item.price,
      quantity: item.qty || item.quantity || 1,
      is_manual: item.is_manual === true || !(item.menu_item_id || item.item_id || item.id),
      notes: item.notes || undefined,
    }));

    const subtotal = items.reduce((sum: number, item: any) => sum + item.price * item.quantity, 0);
    const total = subtotal; // No discount/tip for existing orders

    // Reuse only an active cart so an old paid cart is never reactivated.
    const { data: existingCart, error: existingCartError } = await supabase
      .from('pos_carts')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('cart_session_id', sessionId)
      .is('abandoned_at', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingCartError) {
      console.error('Error finding active POS cart for order:', existingCartError);
      return false;
    }

    const cartData = {
      items,
      discount: 0,
      discount_code: null,
      subtotal,
      total,
      payment_method: 'cash',
      pos_mode: 'simple' as const,
      selected_staff_id: null,
      selected_staff_name: null,
      selected_table_id: null,
      selected_table_number: null,
      cart_context: {version:1,readonly:true,loadedOrderId:orderId,billingOrderIds:[orderId]},
      abandoned_at: null,
    };

    if (existingCart) {
      // Update existing cart
      const { data: updatedCart, error } = await supabase
        .from('pos_carts')
        .update(cartData)
        .eq('id', existingCart.id)
        .eq('tenant_id', tenantId)
        .eq('cart_session_id', sessionId)
        .is('abandoned_at', null)
        .select('id')
        .maybeSingle();

      return !error && updatedCart?.id === existingCart.id;
    } else {
      // Create new cart
      const { error } = await supabase
        .from('pos_carts')
        .insert({
          ...cartData,
          tenant_id: tenantId,
          cart_session_id: sessionId,
        });

      return !error;
    }
  } catch (error) {
    console.error('Error loading order to cart:', error);
    return false;
  }
}
