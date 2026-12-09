const API_BASE = (import.meta.env.VITE_LID_API_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export function getApiOrigin(): string {
  return API_BASE || window.location.origin;
}

export async function apiRequest<T>(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    principalToken?: string;
    idempotencyKey?: string;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (opts.principalToken) {
    headers['x-principal-token'] = opts.principalToken;
  }
  if (opts.idempotencyKey) {
    headers['idempotency-key'] = opts.idempotencyKey;
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      throw new Error('Server took too long to respond — please tap Retry.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data as { error?: { message?: string; code?: string } })?.error?.message ??
      `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export function formatCents(minor: number, currency = 'USD'): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const dollars = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${currency === 'USD' ? '$' : `${currency} `}${dollars.toLocaleString('en-US')}.${cents}`;
}

export function dollarsToMinor(dollars: number): number {
  if (!Number.isFinite(dollars) || dollars <= 0) {
    throw new Error('Amount must be a positive number');
  }
  const minor = Math.round(dollars * 100);
  if (!Number.isSafeInteger(minor) || minor <= 0) {
    throw new Error('Amount must convert to a valid integer minor unit');
  }
  return minor;
}

export function formatTimeRemaining(expiresAtIso: string): string {
  const diffMs = Date.parse(expiresAtIso) - Date.now();
  if (Number.isNaN(diffMs)) return 'unknown';
  if (diffMs <= 0) return 'EXPIRED';
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export async function computeFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  }
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function showToast(message: string, variant: 'success' | 'error' | 'info' = 'info'): void {
  let host = document.querySelector<HTMLDivElement>('#lid-toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'lid-toast-host';
    host.className = 'toast-host';
    document.body.appendChild(host);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${variant}`;
  toast.textContent = message;
  host.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('toast-leave');
    setTimeout(() => toast.remove(), 220);
  }, 3200);
}

export function friendlyStatus(status: string): string {
  switch (status) {
    case 'BLOCKED':
      return 'Waiting on Earlier Step';
    case 'OPEN':
      return 'Ready for Worker';
    case 'CLAIMED':
      return 'In Progress';
    case 'AWAITING_PRINCIPAL_APPROVAL':
      return 'Needs Your Approval';
    case 'COMPLETED':
      return 'Done & Paid';
    case 'CANCELLED':
      return 'Cancelled';
    case 'EXPIRED':
      return 'Expired';
    case 'ACTIVE':
      return 'Active';
    case 'CLOSED':
      return 'Closed';
    default:
      return status;
  }
}

export function humanizeKey(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]+/g, ' ')
    .replace(/^\s*\w/, (c) => c.toUpperCase())
    .trim();
}

export function renderKeyValuesHtml(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (entries.length === 0) {
    return `<div style="font-size:13px;color:var(--ink-muted);">No additional details</div>`;
  }
  return `
    <div class="kv-list">
      ${entries
        .map(([k, v]) => {
          const valStr = Array.isArray(v)
            ? v.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join(', ')
            : typeof v === 'boolean'
              ? v
                ? 'Yes'
                : 'No'
              : typeof v === 'object'
                ? JSON.stringify(v)
                : String(v);
          return `
            <div class="kv-row">
              <span class="kv-key">${escapeHtml(humanizeKey(k))}</span>
              <span class="kv-val">${escapeHtml(valStr)}</span>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}
