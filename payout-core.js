// পেআউট অ্যাকাউন্ট — শেয়ার্ড নিয়ম (ক্রেতা ও রিসেলার দুই জায়গায় একই)।
// ডেটা-পথ:
//   customerPayouts/<cuid>/<method>   → ক্রেতার উইথড্র অ্যাকাউন্ট
//   resellerPayouts/<phone>/<method>  → রিসেলারের উইথড্র অ্যাকাউন্ট
// প্রতিটি রেকর্ড: { method, number, holder, branch, locked, createdAt, updatedAt, by }
// locked:true মানে ক্লায়েন্ট এডিট/ডিলিট করতে পারবে না (rules-এ বাধ্যতামূলক)। শুধু অ্যাডমিন আনলক করতে পারে।

export const METHODS = ['bkash', 'nagad', 'rocket', 'upay', 'bank'];
export const METHOD_SET = new Set(METHODS);
export const MOBILE_METHODS = new Set(['bkash', 'nagad', 'rocket', 'upay']);

const MOBILE_OK = /^01[3-9][0-9]{8}$/;          // বাংলাদেশ মোবাইল, ১১ সংখ্যা
const BANK_OK = /^[0-9A-Za-z\-]{6,30}$/;        // ব্যাংক অ্যাকাউন্ট নম্বর
const HOLDER_MAX = 80;
const BRANCH_MAX = 80;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

// ইনপুট যাচাই। সফল হলে স্বচ্ছ অবজেক্ট; ব্যর্থ হলে { error: 'কোড' }।
export function validateAccount(input = {}) {
  const method = String(input.method || '').trim();
  if (!METHOD_SET.has(method)) return { error: 'BAD_METHOD' };
  const rawNumber = String(input.number == null ? '' : input.number).replace(/\s+/g, '');
  if (MOBILE_METHODS.has(method)) {
    if (!MOBILE_OK.test(rawNumber)) return { error: 'BAD_NUMBER' };
  } else {
    if (!BANK_OK.test(rawNumber)) return { error: 'BAD_NUMBER' };
  }
  const holder = clean(input.holder, HOLDER_MAX);
  if (method === 'bank' && holder.length < 2) return { error: 'HOLDER_REQUIRED' };
  const branch = clean(input.branch, BRANCH_MAX);
  return { method, number: rawNumber, holder, branch };
}

// শেষ ৪ সংখ্যা ছাড়া বাকি মাস্ক — লগ ও অ্যাডমিন ভিউয়ের জন্য
export function maskNumber(n) {
  const s = String(n || '');
  if (s.length <= 4) return '••••';
  return '•••• ' + s.slice(-4);
}

// স্টোরেজ থেকে পড়া রেকর্ড → নিরাপদ আকার (কোনো ফাঁকা/ভুল ফিল্ড নয়)
export function normalizeStored(raw, method) {
  if (!raw || typeof raw !== 'object') return null;
  if (String(raw.method || method) !== method) return null;
  const number = String(raw.number || '');
  if (!number) return null;
  return {
    method,
    number,
    holder: String(raw.holder || ''),
    branch: String(raw.branch || ''),
    locked: raw.locked === true,
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

// পথ তৈরি — side: 'customer' | 'reseller'
export function payoutPath(side, id, method) {
  const root = side === 'customer' ? 'customerPayouts' : (side === 'reseller' ? 'resellerPayouts' : null);
  if (!root || !id || !METHOD_SET.has(method)) return null;
  return root + '/' + String(id) + '/' + method;
}
