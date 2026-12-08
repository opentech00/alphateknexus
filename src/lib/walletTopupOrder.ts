interface WalletTopupOrder {
  id: string;
  reference?: string;
}

const memory = new Map<string, WalletTopupOrder>();

function key(userId: string, amount: number) {
  return `atn_monime_topup:${userId}:${Math.round(amount * 100)}`;
}

function read(orderKey: string): WalletTopupOrder | undefined {
  try {
    const raw = localStorage.getItem(orderKey);
    if (raw) return JSON.parse(raw) as WalletTopupOrder;
    return undefined;
  } catch {
    return memory.get(orderKey);
  }
}

function write(orderKey: string, order: WalletTopupOrder | undefined) {
  if (order) memory.set(orderKey, order);
  else memory.delete(orderKey);
  try {
    if (order) localStorage.setItem(orderKey, JSON.stringify(order));
    else localStorage.removeItem(orderKey);
  } catch {
    // Keep the submission stable while the app remains open even without browser storage.
  }
}

export function reserveWalletTopupOrder(userId: string, amount: number): WalletTopupOrder {
  const orderKey = key(userId, amount);
  const existing = read(orderKey);
  if (existing) return existing;
  const order = { id: crypto.randomUUID() };
  write(orderKey, order);
  return order;
}

export async function reserveWalletTopupOrderAcrossTabs(userId: string, amount: number): Promise<WalletTopupOrder> {
  const reserve = () => reserveWalletTopupOrder(userId, amount);
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(key(userId, amount), reserve);
  return reserve();
}

export function attachWalletTopupReference(userId: string, amount: number, orderId: string, reference: string) {
  const orderKey = key(userId, amount);
  const order = read(orderKey);
  if (order?.id === orderId) write(orderKey, { ...order, reference });
}

export function reconcileWalletTopupOrder(userId: string, amount: number, previous: string, current: string, finished: boolean) {
  const orderKey = key(userId, amount);
  const order = read(orderKey);
  if (!order?.reference || (order.reference !== previous && order.reference !== current)) return;
  if (finished) write(orderKey, undefined);
  else if (order.reference !== current) write(orderKey, { ...order, reference: current });
}
