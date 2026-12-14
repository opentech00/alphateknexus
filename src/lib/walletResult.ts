const KEY = 'atn_wallet_topup_result';

export function rememberWalletTopupResult(reference: string) {
  try { sessionStorage.setItem(KEY, reference); } catch { /* the wallet can still open from the current page */ }
  window.dispatchEvent(new CustomEvent('atn-wallet-topup-result', { detail: reference }));
}

export function readWalletTopupResult(): string {
  try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; }
}

export function clearWalletTopupResult() {
  try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
}
