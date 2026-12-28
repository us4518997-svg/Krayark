import type { SupabaseClient } from '@supabase/supabase-js';

export interface MockCheckoutPayload {
  razorpay_payment_id: string;
  razorpay_signature: string;
}

export interface CreateRazorpayOrderResponse {
  key_id: string;
  razorpay_order_id: string;
  amount: number;
  amount_inr: number;
  currency: string;
  receipt: string;
  product_name: string;
  mock_mode: boolean;
  mock_checkout?: MockCheckoutPayload;
}

export interface VerifyRazorpayPaymentResponse {
  ok: boolean;
  already_paid?: boolean;
  order_id?: string;
  status?: string;
  escrow_status?: string;
  payment_status?: string;
}

export interface RazorpaySuccessResult {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => {
      open: () => void;
      on: (event: string, handler: (resp: unknown) => void) => void;
    };
  }
}

async function extractFunctionError(error: unknown, fallback: string): Promise<string> {
  if (error && typeof error === 'object') {
    const maybeCtx = (error as { context?: Response }).context;
    if (maybeCtx && typeof maybeCtx.json === 'function') {
      try {
        const body = await maybeCtx.clone().json();
        if (body?.error) return String(body.error);
      } catch {
        // ignore JSON parse failure
      }
    }
    if ('message' in error && typeof (error as { message: unknown }).message === 'string') {
      return (error as { message: string }).message;
    }
  }
  return fallback;
}

export function loadRazorpayScript(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.Razorpay) return Promise.resolve(true);

  return new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://checkout.razorpay.com/v1/checkout.js"]',
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean(window.Razorpay)), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export async function createRazorpayOrder(
  supabase: SupabaseClient,
  params: { order_id: string; product_id: string; quantity?: number },
): Promise<CreateRazorpayOrderResponse> {
  const { data, error } = await supabase.functions.invoke('create-razorpay-order', {
    body: params,
  });

  if (error) {
    throw new Error(await extractFunctionError(error, 'Failed to initialize Razorpay payment'));
  }
  if (!data || data.error) {
    throw new Error(String(data?.error ?? 'Failed to initialize Razorpay payment'));
  }
  return data as CreateRazorpayOrderResponse;
}

export async function verifyRazorpayPayment(
  supabase: SupabaseClient,
  params: RazorpaySuccessResult,
): Promise<VerifyRazorpayPaymentResponse> {
  const { data, error } = await supabase.functions.invoke('verify-razorpay-payment', {
    body: params,
  });

  if (error) {
    throw new Error(await extractFunctionError(error, 'Payment verification failed'));
  }
  if (!data?.ok) {
    throw new Error(String(data?.error ?? 'Payment verification failed'));
  }
  return data as VerifyRazorpayPaymentResponse;
}

export async function openLiveRazorpayCheckout(options: {
  order: CreateRazorpayOrderResponse;
  buyerName?: string;
  buyerEmail?: string;
  description?: string;
}): Promise<RazorpaySuccessResult> {
  const loaded = await loadRazorpayScript();
  if (!loaded || !window.Razorpay) {
    throw new Error('Could not load Razorpay Checkout. Check your internet connection.');
  }

  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay!({
      key: options.order.key_id,
      amount: options.order.amount,
      currency: options.order.currency,
      name: 'Krayark',
      description: options.description ?? options.order.product_name,
      order_id: options.order.razorpay_order_id,
      prefill: {
        name: options.buyerName ?? '',
        email: options.buyerEmail ?? '',
      },
      theme: { color: '#10b981' },
      handler: (response: RazorpaySuccessResult) => resolve(response),
      modal: {
        ondismiss: () => reject(new Error('PAYMENT_CANCELLED')),
      },
    });

    rzp.on('payment.failed', (resp: unknown) => {
      const desc =
        (resp as { error?: { description?: string } })?.error?.description ??
        'Payment failed. Please try again.';
      reject(new Error(desc));
    });

    rzp.open();
  });
}
